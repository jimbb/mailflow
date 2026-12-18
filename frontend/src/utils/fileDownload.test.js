import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  canShareFile,
  deliverFile,
  filenameFromDisposition,
  isStandaloneIosPwa,
  sharePreparedFile,
  triggerBlobDownload,
} from './fileDownload.js';

function fakeEnv() {
  const events = [];
  const doc = {
    body: {
      appendChild(el) { events.push(['append', el.href, el.download]); },
    },
    createElement(tag) {
      const el = {
        tag,
        href: '',
        download: undefined,
        click() { events.push(['click', el.href, el.download]); },
        remove() { events.push(['remove', el.href]); },
      };
      return el;
    },
  };
  let seq = 0;
  const urlApi = {
    createObjectURL(blob) {
      const url = `blob:test/${++seq}:${blob.type}`;
      events.push(['createObjectURL', url]);
      return url;
    },
    revokeObjectURL(url) { events.push(['revokeObjectURL', url]); },
  };
  return { events, doc, urlApi };
}

describe('isStandaloneIosPwa', () => {
  it('is true only when navigator.standalone is truthy', () => {
    assert.equal(isStandaloneIosPwa({ standalone: true }), true);
    assert.equal(isStandaloneIosPwa({ standalone: false }), false);
    assert.equal(isStandaloneIosPwa({}), false);
    assert.equal(isStandaloneIosPwa(null), false);
  });
});

describe('filenameFromDisposition', () => {
  it('prefers RFC 5987 UTF-8 filename* over quoted filename', () => {
    const header = 'attachment; filename="fallback.zip"; filename*=UTF-8\'\'report%20Q4.zip';
    assert.equal(filenameFromDisposition(header, 'default.zip'), 'report Q4.zip');
  });

  it('parses quoted and bare filenames and strips path separators', () => {
    assert.equal(filenameFromDisposition('attachment; filename="weekly-export.csv"'), 'weekly-export.csv');
    assert.equal(filenameFromDisposition('attachment; filename=../secret/data.csv'), '..secretdata.csv');
    assert.equal(filenameFromDisposition('attachment; filename=notes.eml'), 'notes.eml');
  });

  it('falls back when header is absent or malformed', () => {
    assert.equal(filenameFromDisposition(null, 'attachments.zip'), 'attachments.zip');
    assert.equal(filenameFromDisposition('attachment; filename*=UTF-8\'\'%E0%A4%A', 'fallback.bin'), 'fallback.bin');
  });
});

describe('deliverFile', () => {
  it('uses an anchor download on regular browsers', async () => {
    const { events, doc, urlApi } = fakeEnv();
    const shared = [];
    const nav = {
      standalone: false,
      canShare: () => true,
      share: async (data) => { shared.push(data); },
    };
    const blob = new Blob(['a,b\n1,2\n'], { type: 'text/csv' });
    const res = await deliverFile(blob, 'weekly.csv', { nav, doc, urlApi, revokeDelayMs: 0 });
    assert.equal(res.outcome, 'downloaded');
    assert.deepEqual(shared, []);
    assert.deepEqual(events.map(e => e[0]), ['createObjectURL', 'append', 'click', 'remove', 'revokeObjectURL']);
    assert.equal(events.find(e => e[0] === 'click')[2], 'weekly.csv');
  });

  it('shares files via Web Share in an iOS standalone PWA without navigating', async () => {
    const { events, doc, urlApi } = fakeEnv();
    const shared = [];
    const nav = {
      standalone: true,
      canShare: ({ files }) => Array.isArray(files) && files.length === 1,
      share: async (data) => { shared.push(data); },
    };
    const blob = new Blob(['a,b\n1,2\n'], { type: 'text/csv' });
    const res = await deliverFile(blob, 'weekly.csv', { nav, doc, urlApi, revokeDelayMs: 0 });
    assert.equal(res.outcome, 'shared');
    assert.equal(shared.length, 1);
    assert.equal(shared[0].files[0].name, 'weekly.csv');
    assert.equal(shared[0].files[0].type, 'text/csv');
    assert.deepEqual(events, [], 'must not click an anchor in standalone PWA');
  });

  it('treats AbortError as a cancelled share instead of navigating away', async () => {
    const { events, doc, urlApi } = fakeEnv();
    const nav = {
      standalone: true,
      canShare: () => true,
      share: async () => { throw Object.assign(new Error('cancelled'), { name: 'AbortError' }); },
    };
    const res = await deliverFile(new Blob(['hello']), 'notes.txt', { nav, doc, urlApi, revokeDelayMs: 0 });
    assert.equal(res.outcome, 'cancelled');
    assert.deepEqual(events, []);
  });

  it('returns needs-gesture when user activation expired and caller can retry synchronously', async () => {
    const { events, doc, urlApi } = fakeEnv();
    let calls = 0;
    const nav = {
      standalone: true,
      canShare: () => true,
      share: async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('not allowed'), { name: 'NotAllowedError' });
      },
    };
    const blob = new Blob(['x,y\n'], { type: 'text/csv' });
    const first = await deliverFile(blob, 'slow.csv', {
      nav, doc, urlApi, revokeDelayMs: 0, deferOnGestureExpired: true,
    });
    assert.equal(first.outcome, 'needs-gesture');
    assert.equal(first.file.name, 'slow.csv');
    assert.deepEqual(events, [], 'must not fall back to navigating away before offering a tap');

    const second = await sharePreparedFile(first.file, { nav, doc, urlApi, revokeDelayMs: 0 });
    assert.equal(second.outcome, 'shared');
    assert.equal(calls, 2);
    assert.deepEqual(events, []);
  });

  it('falls back to blob download when canShare declines the file', async () => {
    const { events, doc, urlApi } = fakeEnv();
    const nav = {
      standalone: true,
      canShare: () => false,
      share: async () => { throw new Error('should not be called'); },
    };
    const res = await deliverFile(new Blob(['bin']), 'archive.bin', { nav, doc, urlApi, revokeDelayMs: 0 });
    assert.equal(res.outcome, 'downloaded');
    assert.equal(events.find(e => e[0] === 'click')[2], 'archive.bin');
  });

  it('canShareFile handles throwing or missing navigator.canShare safely', () => {
    const file = new File(['x'], 'x.txt', { type: 'text/plain' });
    assert.equal(canShareFile(file, {}), false);
    assert.equal(canShareFile(file, { share: () => {}, canShare: () => { throw new TypeError(); } }), false);
    assert.equal(triggerBlobDownload(null, 'x.txt'), false);
  });
});
