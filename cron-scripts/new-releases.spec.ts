import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import newReleases, { orderByRecordType } from './new-releases';
import {
  cleanAll,
  nockGetFavouriteArtists,
  nockGetBatch,
  nockGetPlaylist,
  nockGetPlaylistIdTracks,
  nockGetListeningHistory,
  nockPostPlaylistIdTracksCapture,
  nockDeletePlaylistIdTracksCapture,
  nockPostPlaylistDescriptionCapture,
  nockPostPlaylistDescriptionError,
  nockRespondError,
  nockStatus,
  nockPostPlaylistIdTracksOrderCapture,
} from '../utils/nocks';
import { getErrorCount, resetErrorCount } from '../utils/logger';

const asDate = (time: number) => new Date(time).toISOString().slice(0, 10);
const today = () => asDate(Date.now());
const daysAgo = (days: number) => asDate(Date.now() - days * 24 * 60 * 60 * 1000);
const inDays = (days: number) => asDate(Date.now() + days * 24 * 60 * 60 * 1000);

const album = (id: number, release_date: string, record_type = 'album') => ({
  id,
  title: `Album ${id}`,
  release_date,
  record_type,
});

// The batch endpoint answers one entry per call, in order
const batch = (...entries: unknown[][]) => ({
  batch_result: entries.map(data => ({ data })),
});

// A playlist holding nothing, so every released track is new
const emptyPlaylist = () => nockGetPlaylistIdTracks(1, { data: [] });
const playable = (id: number) => ({ id, readable: true });
const unplayable = (id: number) => ({ id, readable: false });
const holding = (...ids: number[]) => nockGetPlaylistIdTracks(1, { data: ids.map(id => ({ id })) });

// Nothing played, so nothing is taken out
const nothingPlayed = () => nockGetListeningHistory();
const played = (...ids: number[]) => nockGetListeningHistory({ data: ids.map(id => ({ id })) });

const args = { access_token: 'token', playlistId: 123456789 };

// A playlist whose tracks say which album they came from, which is what the
// ordering reads. [trackId, albumId] pairs.
const holdingFrom = (...pairs: [number, number][]) =>
  nockGetPlaylistIdTracks(1, {
    data: pairs.map(([id, from]) => ({ id, album: { id: from } })),
    total: pairs.length,
  });

// The workflow checks a branch out at .state; here it is a scratch directory,
// so the tests never touch the repository
const remembering = (poured: Record<string, string> = {}) => {
  const file = join(mkdtempSync(join(tmpdir(), 'dzr-state-')), 'poured.json');
  writeFileSync(file, JSON.stringify(poured));
  process.env.DZR_STATE_FILE = file;
  return {
    file,
    read: () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>,
  };
};

describe('new-releases', () => {
  // The retry would otherwise hold the gateway test for a second
  beforeAll(() => {
    process.env.DZR_RETRY_DELAY_MS = '0';
  });

  afterAll(() => {
    delete process.env.DZR_RETRY_DELAY_MS;
  });

  afterEach(() => {
    cleanAll();
    delete process.env.DZR_STATE_FILE;
  });

  describe('pouring releases in', () => {
    test('adds the tracks of a release inside the window', async () => {
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today())]));
      nockGetBatch(batch([playable(101), playable(102)]));
      const { scope, captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(scope.isDone()).toBeTruthy();
      expect(captured).toEqual(['101,102']);
    });

    test('ignores a release older than the window', async () => {
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, daysAgo(20))]));
      const post = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases({ ...args, days: 15 });

      expect(post.scope.isDone()).toBeFalsy();
    });

    test('adds nothing that is already in the playlist', async () => {
      nockGetPlaylist();
      holding(101);
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today())]));
      nockGetBatch(batch([playable(101), playable(102)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(captured).toEqual(['102']);
    });

    test('asks for an album released by two favourites only once', async () => {
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists({ data: [{ id: 11 }, { id: 12 }] });
      nockGetBatch(batch([album(1, today())], [album(1, today())]));
      nockGetBatch(batch([playable(101)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(captured).toEqual(['101']);
    });

    test('keeps only the record types it was given', async () => {
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today(), 'album'), album(2, today(), 'compile')]));
      nockGetBatch(batch([playable(101)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases({ ...args, recordTypes: ['album'] });

      expect(captured).toEqual(['101']);
    });

    test('keeps going when one artist of a batch fails', async () => {
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists({ data: [{ id: 11 }, { id: 12 }] });
      nockGetBatch({
        batch_result: [{ error: { message: 'nope' } }, { data: [album(2, today())] }],
      });
      nockGetBatch(batch([playable(201)]));
      const { captured } = nockPostPlaylistIdTracksCapture();

      await newReleases(args);

      expect(captured).toEqual(['201']);
    });

    test('reports an error rather than throwing when the artists cannot be read', async () => {
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockRespondError(/\/user\/me\/artists/);
      const post = nockPostPlaylistIdTracksCapture();

      await newReleases(args);

      expect(post.scope.isDone()).toBeFalsy();
    });
  });

  describe('a release that is not out yet', () => {
    test('gives up the single Deezer already lets us play', async () => {
      // The single is out, the album it sits on is dated next month
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, inDays(30))]));
      nockGetBatch(batch([playable(101), unplayable(102), unplayable(103)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(captured).toEqual(['101']);
    });

    test('pours in nothing when none of it plays yet', async () => {
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, inDays(7))]));
      nockGetBatch(batch([unplayable(101), unplayable(102)]));
      const post = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(post.scope.isDone()).toBeFalsy();
    });

    test('pours the rest of it in on the day it comes out', async () => {
      // The mark a run leaves never reaches a date that has not come, so the
      // album is still inside the window when it does
      nockGetPlaylist({ description: `[dzr-cron:${today()}]` });
      holding(101);
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today())]));
      nockGetBatch(batch([playable(101), unplayable(102), unplayable(103)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(captured).toEqual(['102,103']);
    });

    test('never holds back a track of a release that is already out', async () => {
      // Deezer calling a track unplayable today is not a reason to lose it for
      // good: the mark moves past the album, and nothing would look again
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, daysAgo(1))]));
      nockGetBatch(batch([playable(101), unplayable(102)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(captured).toEqual(['101,102']);
    });

    test('is poured in on the day it comes out', async () => {
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today())]));
      nockGetBatch(batch([playable(101)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(captured).toEqual(['101']);
    });
  });

  describe('when Deezer gives up', () => {
    // Nine runs in a hundred died on a 504 from the gateway, on the batch
    // asking for the albums of fifty artists. The run is worth finishing: the
    // played tracks still go, and the day covered stays where it was so the
    // next run reads those artists again.
    test('finishes the run and leaves the day covered alone', async () => {
      resetErrorCount();
      nockGetPlaylist();
      holding(101, 102);
      played(102);
      nockGetFavouriteArtists();
      nockStatus(/\/batch/, 504, 2);
      const removal = nockDeletePlaylistIdTracksCapture();
      const mark = nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(removal.scope.isDone()).toBeTruthy();
      expect(mark.scope.isDone()).toBeFalsy();
      // A gateway is not an error worth turning the run red over
      expect(getErrorCount()).toBe(0);
    });

    // A refused token is not transient, and carrying on would hide it
    test('stops on a refusal that survives all three tries', async () => {
      resetErrorCount();
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockStatus(/\/batch/, 403, 3);
      const mark = nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(mark.scope.isDone()).toBeFalsy();
      expect(getErrorCount()).toBe(1);
    });
  });

  describe('the order it arrives in', () => {
    describe('orderByRecordType', () => {
      const albumOf = new Map([
        [101, 1],
        [102, 1],
        [201, 2],
        [301, 3],
        [401, 4],
        [501, 5],
      ]);
      const kinds = new Map([
        [1, 'album'],
        [2, 'single'],
        [3, 'ep'],
        [4, 'compile'],
      ]);

      test('puts a single first, then an EP, then an album, then a reissue', () => {
        expect(orderByRecordType([101, 201, 301, 401], albumOf, kinds)).toEqual([201, 301, 101, 401]);
      });

      // So a run that changes nothing asks Deezer for nothing
      test('keeps the order it had within one kind', () => {
        expect(orderByRecordType([102, 101], albumOf, kinds)).toEqual([102, 101]);
      });

      // An artist Deezer refused this run leaves its albums unknown, and an
      // unknown kind must not jump the queue
      test('leaves an unknown kind with the albums', () => {
        expect(orderByRecordType([501, 201, 101], albumOf, kinds)).toEqual([201, 501, 101]);
      });
    });

    test('pours a single in ahead of an album', async () => {
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today(), 'album'), album(2, today(), 'single')]));
      nockGetBatch(batch([playable(101), playable(102)], [playable(201)]));
      const added = nockPostPlaylistIdTracksCapture();
      const ordered = nockPostPlaylistIdTracksOrderCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(added.captured).toEqual(['101,102,201']);
      expect(ordered.captured).toEqual(['201,101,102']);
    });

    // The playlist was filled before this rule existed, so the first run that
    // sees it has to put it right even with nothing new to pour in
    test('reorders what is already there when nothing new arrives', async () => {
      nockGetPlaylist();
      holdingFrom([101, 1], [201, 2]);
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, daysAgo(90), 'album'), album(2, daysAgo(90), 'single')]));
      const added = nockPostPlaylistIdTracksCapture();
      const ordered = nockPostPlaylistIdTracksOrderCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(added.scope.isDone()).toBeFalsy();
      expect(ordered.captured).toEqual(['201,101']);
    });

    test('asks for nothing when the order is already right', async () => {
      nockGetPlaylist();
      holdingFrom([201, 2], [101, 1]);
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, daysAgo(90), 'album'), album(2, daysAgo(90), 'single')]));
      const ordered = nockPostPlaylistIdTracksOrderCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(ordered.scope.isDone()).toBeFalsy();
    });

    // Deezer takes the whole playlist in one order, so reordering on a partial
    // read would rewrite the playlist to whatever arrived
    test('leaves the order alone when fewer tracks arrived than claimed', async () => {
      resetErrorCount();
      nockGetPlaylist();
      nockGetPlaylistIdTracks(1, { data: [{ id: 101, album: { id: 1 } }], total: 40 });
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, daysAgo(90), 'album'), album(2, daysAgo(90), 'single')]));
      const ordered = nockPostPlaylistIdTracksOrderCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(ordered.scope.isDone()).toBeFalsy();
      expect(getErrorCount()).toBe(0);
    });
  });

  describe('what earlier runs poured in', () => {
    // The bug this file exists for: a track leaves the playlist, falls out of
    // the listening history within hours, and its album is still inside the
    // window, so the next run pours it straight back in. Measured seven times
    // over two weeks before what had been poured in was written down.
    test('never pours a track in twice', async () => {
      remembering({ 101: today() });
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today())]));
      nockGetBatch(batch([playable(101), playable(102)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(captured).toEqual(['102']);
    });

    // Taking a track out by hand says you do not want it, and nothing else in
    // Deezer records that: it is gone from the playlist and it was never played
    test('never pours back a track taken out by hand', async () => {
      const state = remembering();
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today())]));
      nockGetBatch(batch([playable(101)]));
      const first = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);
      expect(first.captured).toEqual(['101']);

      // The owner deletes it: the playlist is empty again, nothing was played
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today())]));
      nockGetBatch(batch([playable(101)]));
      const second = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(second.scope.isDone()).toBeFalsy();
      expect(state.read()).toEqual({ 101: today() });
    });

    test('writes down what it pours in, at once', async () => {
      const state = remembering();
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, daysAgo(1))]));
      nockGetBatch(batch([playable(101), playable(102)]));
      nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      // The album's release date, not the day it was poured in: that is what
      // the window compares against
      expect(state.read()).toEqual({ 101: daysAgo(1), 102: daysAgo(1) });
    });

    // An id is only worth keeping while its album can still fall inside the
    // window, and the file would grow for ever otherwise
    test('forgets an album that fell out of the window', async () => {
      const state = remembering({ 900: daysAgo(30), 901: daysAgo(1) });
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today())]));
      nockGetBatch(batch([playable(101)]));
      nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases({ ...args, days: 15 });

      expect(state.read()).toEqual({ 101: today(), 901: daysAgo(1) });
    });

    // A single out before its album is remembered by the album's date, which is
    // in the future, so it survives every pruning until the album is out. Keyed
    // on the day it was poured in it would be forgotten first, and poured again.
    test('keeps a track of an album that is not out yet', async () => {
      const state = remembering();
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, inDays(30))]));
      nockGetBatch(batch([playable(101), unplayable(102)]));
      nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases({ ...args, days: 15 });

      expect(state.read()).toEqual({ 101: inDays(30) });
    });

    // A run from a terminal has no branch checked out. It works as it did
    // before rather than refusing to run, and says so.
    test('warns rather than stops when there is nowhere to write', async () => {
      resetErrorCount();
      process.env.DZR_STATE_FILE = '/nowhere/at/all/poured.json';
      nockGetPlaylist();
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today())]));
      nockGetBatch(batch([playable(101)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(captured).toEqual(['101']);
      expect(getErrorCount()).toBe(0);
    });
  });

  describe('what has already been heard', () => {
    test('takes a played track out of the playlist', async () => {
      nockGetPlaylist();
      holding(101, 102);
      played(102);
      nockGetFavouriteArtists();
      nockGetBatch(batch([]));
      const { scope, captured } = nockDeletePlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(scope.isDone()).toBeTruthy();
      expect(captured.songs).toBe('102');
    });

    test('takes it out even when there is no new release to pour in', async () => {
      // Running this cron does the whole of what its name promises, rather
      // than half of it with the other half in a cron of its own
      nockGetPlaylist();
      holding(101);
      played(101);
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, daysAgo(90))]));
      const { scope } = nockDeletePlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(scope.isDone()).toBeTruthy();
    });

    test('never pours back a release that has already been played', async () => {
      nockGetPlaylist();
      emptyPlaylist();
      played(101);
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, today())]));
      nockGetBatch(batch([playable(101), playable(102)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(captured).toEqual(['102']);
    });

    test('leaves the mark where it was when the history cannot be read', async () => {
      // Those releases have to stay reachable for the next run
      nockGetPlaylist({ description: 'Sorties [dzr-cron:2020-01-01]' });
      emptyPlaylist();
      nockRespondError(/\/user\/me\/history/);
      nockGetFavouriteArtists();
      nockGetBatch(batch([]));
      const { scope } = nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(scope.isDone()).toBeFalsy();
    });
  });

  describe('the mark left in the description', () => {
    test('starts from it rather than from the window', async () => {
      nockGetPlaylist({ description: 'Sorties [dzr-cron:2020-01-01]' });
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, daysAgo(80))]));
      nockGetBatch(batch([playable(101)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases({ ...args, days: 15 });

      expect(captured).toEqual(['101']);
    });

    test('ignores a release the mark has already covered', async () => {
      nockGetPlaylist({ description: `[dzr-cron:${today()}]` });
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, daysAgo(10))]));
      const post = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(post.scope.isDone()).toBeFalsy();
    });

    test('looks slightly further back than the day it wrote down', async () => {
      nockGetPlaylist({ description: `[dzr-cron:${today()}]` });
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([album(1, daysAgo(1))]));
      nockGetBatch(batch([playable(101)]));
      const { captured } = nockPostPlaylistIdTracksCapture();
      nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(captured).toEqual(['101']);
    });

    test('keeps what the owner wrote and replaces its own mark', async () => {
      nockGetPlaylist({ description: 'Sorties [dzr-cron:2020-01-01]' });
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([]));
      const { scope, captured } = nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(scope.isDone()).toBeTruthy();
      expect(captured.description).toBe(`Sorties [dzr-cron:${today()}]`);
    });

    test('is not written at all when the answer carries no description', async () => {
      nockGetPlaylist({ id: 123456789 });
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([]));
      const { scope } = nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(scope.isDone()).toBeFalsy();
    });

    test('turns the run red when Deezer refuses the write', async () => {
      nockGetPlaylist({ description: 'Sorties' });
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch(batch([]));
      nockPostPlaylistDescriptionError();

      const before = getErrorCount();
      await newReleases(args);

      expect(getErrorCount()).toBe(before + 1);
    });

    test('is left alone when an artist could not be read', async () => {
      nockGetPlaylist({ description: 'Sorties [dzr-cron:2020-01-01]' });
      emptyPlaylist();
      nothingPlayed();
      nockGetFavouriteArtists();
      nockGetBatch({ batch_result: [{ error: { message: 'nope' } }] });
      const { scope } = nockPostPlaylistDescriptionCapture();

      await newReleases(args);

      expect(scope.isDone()).toBeFalsy();
    });
  });
});
