import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import {
  RECORD_TYPES, certStatus, confirmChanges, decide, inspectCertificate, lookup, makeResolver, messages, printable, readRecords, run,
} from '../domains.mjs';

const NOW = new Date('2027-01-05T08:00:00Z');
const T0 = '2027-01-05T08:00:00.000Z';
const T1 = '2027-01-06T08:00:00.000Z';
const DAY = 86_400_000;
const at = (days) => new Date(NOW.getTime() + days * DAY).toISOString();
const noSleep = async () => {};

/** A fake DNS: "name TYPE" -> raw answer (as Node returns it), or an error code. Missing = no records. */
function fakeResolver(table) {
  const calls = [];
  const answer = (type) => async (name) => {
    calls.push(`${name} ${type}`);
    const v = table[`${name} ${type}`];
    if (v === undefined) throw Object.assign(new Error('no data'), { code: 'ENODATA' });
    if (typeof v === 'string') throw Object.assign(new Error(v), { code: v });
    return typeof v === 'function' ? v() : v;
  };
  return {
    calls,
    resolve4: answer('A'), resolve6: answer('AAAA'), resolveCname: answer('CNAME'), resolveMx: answer('MX'),
    resolveNs: answer('NS'), resolveTxt: answer('TXT'), resolveCaa: answer('CAA'),
  };
}

const DMARC_NONE = [['v=DMARC1; p=none; rua=mailto:rua@example.test']];
const DMARC_QUARANTINE = [['v=DMARC1; p=quarantine; rua=mailto:rua@example.test']];
const DNS_TABLE = (dmarc = DMARC_NONE) => ({
  'example.test A': ['192.0.2.10'],
  'example.test MX': [{ exchange: 'MX01.Mail.Example.', priority: 10 }, { exchange: 'mx00.mail.example', priority: 10 }],
  'example.test TXT': [['v=spf1 include:_spf.mail.example ', '~all']],
  '_dmarc.example.test TXT': dmarc,
  'www.example.test CNAME': ['example.test.'],
  'shop.example.test A': ['192.0.2.20'],
});
const CONFIG = {
  certificates: ['example.test', 'shop.example.test'],
  warnDays: 14,
  dns: [
    { name: 'example.test', types: ['A', 'AAAA', 'MX', 'TXT'] },
    { name: '_dmarc.example.test', types: ['TXT'] },
    { name: 'www.example.test', types: ['CNAME', 'A', 'AAAA'] },
    { name: 'shop.example.test', types: ['CNAME', 'A'] },
  ],
};
const goodCert = { reachable: true, error: '', validFrom: at(-30), validTo: at(60), issuer: 'Test CA' };

describe('DNS lookups', () => {
  it('turns answers into sorted, comparable text', async () => {
    const r = fakeResolver({
      ...DNS_TABLE(),
      'example.test CAA': [{ critical: 0, issue: 'letsencrypt.org' }, { critical: 0, iodef: 'mailto:x@example.test' }],
      'example.test NS': ['NS2.Example.', 'ns1.example'],
    });
    assert.deepEqual((await lookup(r, 'example.test', 'MX')).values, ['10 mx00.mail.example', '10 mx01.mail.example']);
    assert.deepEqual((await lookup(r, 'example.test', 'TXT')).values, ['v=spf1 include:_spf.mail.example ~all']);
    assert.deepEqual((await lookup(r, 'example.test', 'CAA')).values, ['0 iodef "mailto:x@example.test"', '0 issue "letsencrypt.org"']);
    assert.deepEqual((await lookup(r, 'example.test', 'NS')).values, ['ns1.example', 'ns2.example']);
    assert.deepEqual((await lookup(r, 'www.example.test', 'CNAME')).values, ['example.test']);
  });
  it('writes control characters in records as escapes, so a record cannot start a new log line', async () => {
    const r = fakeResolver({ 'example.test TXT': [['v=spf1 ~all\n::error::fake', '\r\u2028x']] });
    const [value] = (await lookup(r, 'example.test', 'TXT')).values;
    assert.equal(value, 'v=spf1 ~all\\u000a::error::fake\\u000d\\u2028x');
    assert.doesNotMatch(value, /[\r\n\u2028]/);
  });
  it('text that would be a GitHub command, or hide a change, is escaped', () => {
    assert.equal(printable('v=spf1 ##[set-env name=X]y \u202Ex\u200By \u{E0041}'), 'v=spf1 ##\\u005bset-env name=X]y \\u202ex\\u200by \\u{e0041}');
    assert.notEqual(printable('v=DMARC1; p=none'), printable('v=DMARC1;\u200B p=none'), 'an invisible change still shows');
  });
  it('"no such name" and "no records" mean none; other errors are tried twice, then reported', async () => {
    const r = fakeResolver({ 'gone.example.test A': 'ENOTFOUND', 'slow.example.test A': 'ETIMEOUT' });
    assert.deepEqual(await lookup(r, 'gone.example.test', 'A'), { ok: true, values: [] });
    assert.deepEqual(await lookup(r, 'example.test', 'AAAA'), { ok: true, values: [] });
    assert.deepEqual(await lookup(r, 'slow.example.test', 'A', { sleep: noSleep }), { ok: false, error: 'ETIMEOUT' });
    assert.equal(r.calls.filter((c) => c === 'slow.example.test A').length, 2);
    let n = 0;
    const flaky = fakeResolver({ 'example.test A': () => (n++ === 0 ? Promise.reject(Object.assign(new Error('x'), { code: 'ESERVFAIL' })) : ['192.0.2.10']) });
    assert.deepEqual(await lookup(flaky, 'example.test', 'A', { sleep: noSleep }), { ok: true, values: ['192.0.2.10'] });
  });
  it('a change is only kept when the second server gives the same answer', async () => {
    const saved = { 'example.test A': ['192.0.2.10'], 'example.test MX': ['10 mx.example'] };
    const records = { 'example.test A': { ok: true, values: ['192.0.2.99'] }, 'example.test MX': { ok: true, values: ['10 mx.example'] } };
    await confirmChanges(records, saved, fakeResolver({ 'example.test A': 'ETIMEOUT' }), { sleep: noSleep });
    assert.equal(records['example.test A'].ok, false);
    assert.equal(records['example.test MX'].ok, true, 'an unchanged record is not asked again');
    const agreed = { 'example.test A': { ok: true, values: ['192.0.2.99'] } };
    await confirmChanges(agreed, saved, fakeResolver({ 'example.test A': ['192.0.2.99'] }), { sleep: noSleep });
    assert.deepEqual(agreed['example.test A'], { ok: true, values: ['192.0.2.99'] });
  });
  it('a DNS server that never answers costs seconds, not minutes', async () => {
    // A real lookup against a silent server on this machine. Node's default settings wait about 22 seconds.
    const silent = dgram.createSocket('udp4');
    await new Promise((resolve) => silent.bind(0, '127.0.0.1', resolve));
    const started = Date.now();
    try {
      await assert.rejects(makeResolver([`127.0.0.1:${silent.address().port}`]).resolve4('example.test'), { code: 'ETIMEOUT' });
    } finally {
      silent.close();
    }
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  });
  it('for a name with a CNAME, compares only the CNAME, not the addresses behind it', async () => {
    const r = fakeResolver(DNS_TABLE());
    const records = await readRecords(CONFIG.dns, r, { sleep: noSleep });
    assert.deepEqual(Object.keys(records), [
      'example.test A', 'example.test AAAA', 'example.test MX', 'example.test TXT', '_dmarc.example.test TXT',
      'www.example.test CNAME', 'shop.example.test CNAME', 'shop.example.test A',
    ]);
    assert.ok(!r.calls.includes('www.example.test A'));
  });
});

describe('certificate status', () => {
  it('a certificate running out in 10 days is "expiring"; 30 days is fine', () => {
    const ten = certStatus({ ...goodCert, validFrom: at(-80), validTo: at(10) }, NOW);
    assert.equal(ten.status, 'expiring');
    assert.match(ten.detail, /^runs out in 10 days, Fri 15 Jan 2027$/);
    assert.equal(certStatus({ ...goodCert, validFrom: at(-60), validTo: at(30) }, NOW).status, 'ok');
  });
  it('a certificate that keeps not renewing moves on to a week left, then two days left', () => {
    const left = (days) => certStatus({ ...goodCert, validFrom: at(days - 90), validTo: at(days) }, NOW).status;
    assert.deepEqual([20, 13, 6.5, 1.5, -1].map(left), ['ok', 'expiring', 'expiring-7', 'expiring-2', 'expired']);
  });
  it('a short-lived certificate is judged by its own lifetime', () => {
    assert.equal(certStatus({ ...goodCert, validFrom: at(-3), validTo: at(3) }, NOW).status, 'ok');
    assert.equal(certStatus({ ...goodCert, validFrom: at(-5), validTo: at(1) }, NOW).status, 'expiring');
  });
  it('expired, wrong name, untrusted and unreachable are told apart', () => {
    assert.deepEqual(certStatus({ ...goodCert, validTo: at(-1), error: 'CERT_HAS_EXPIRED' }, NOW), { status: 'expired', detail: 'ran out on Mon 4 Jan 2027' });
    assert.deepEqual(certStatus({ ...goodCert, error: 'ERR_TLS_CERT_ALTNAME_INVALID' }, NOW), { status: 'invalid', detail: 'the certificate is for a different address' });
    assert.equal(certStatus({ ...goodCert, error: 'SOME_NEW_CODE' }, NOW).detail, 'SOME_NEW_CODE');
    assert.deepEqual(certStatus({ reachable: false, error: 'connection refused' }, NOW), { status: 'unreachable', detail: 'connection refused' });
  });
});

describe('reading a real certificate over TLS', { skip: spawnSync('openssl', ['version']).status !== 0 && 'openssl is not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'certs-'));
  const make = (name, cn) => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`), '-days', '90', '-subj', `/CN=${cn}`,
      '-addext', `subjectAltName=DNS:${cn}`], { stdio: 'ignore' });
    return { key: readFileSync(join(dir, `${name}.key`)), cert: readFileSync(join(dir, `${name}.crt`)) };
  };
  const servers = [];
  const serve = (pair) => new Promise((resolve) => {
    const s = tls.createServer(pair, (sock) => sock.end());
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve(s.address().port));
  });
  let local;
  let other;
  before(() => {
    local = make('local', 'localhost');
    other = make('other', 'other.example.test');
  });
  after(() => servers.forEach((s) => s.close()));
  // Connect to 127.0.0.1 but ask for "localhost", as a browser would.
  const via = (extra = {}) => (o) => tls.connect({ ...o, host: '127.0.0.1', ...extra });

  it('reads the dates of a trusted certificate, and warns when 10 days are left', async () => {
    const port = await serve(local);
    const info = await inspectCertificate('localhost', { port, connect: via({ ca: [local.cert] }) });
    assert.equal(info.reachable, true);
    assert.equal(info.error, '');
    const days = (Date.parse(info.validTo) - Date.now()) / DAY;
    assert.ok(days > 89 && days < 91, `validTo ${info.validTo}`);
    assert.equal(certStatus(info, new Date()).status, 'ok');
    assert.equal(certStatus(info, new Date(Date.parse(info.validTo) - 10 * DAY)).status, 'expiring');
  });
  it('a self-signed certificate, or one for another name, is "invalid"', async () => {
    const port = await serve(local);
    const selfSigned = await inspectCertificate('localhost', { port, connect: via() });
    assert.equal(selfSigned.error, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.equal(certStatus(selfSigned, new Date()).status, 'invalid');
    const wrongPort = await serve(other);
    const wrong = await inspectCertificate('localhost', { port: wrongPort, connect: via({ ca: [other.cert] }) });
    assert.deepEqual(certStatus(wrong, new Date()), { status: 'invalid', detail: 'the certificate is for a different address' });
  });
  it('no server, or a server that never answers, is "unreachable"', async () => {
    const closed = await new Promise((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close(() => resolve(port));
      });
    });
    assert.deepEqual(await inspectCertificate('localhost', { port: closed, connect: via() }), { reachable: false, error: 'connection refused' });
    const held = [];
    const silent = net.createServer((sock) => held.push(sock));
    await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const r = await inspectCertificate('localhost', { port: silent.address().port, timeoutMs: 200, connect: via() });
    assert.deepEqual(r, { reachable: false, error: 'no answer within 0.2 seconds' });
    held.forEach((s) => s.destroy());
    silent.close();
  });
});

describe('decide and messages (what to report)', () => {
  const recs = (map) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, Array.isArray(v) ? { ok: true, values: v } : { ok: false, error: v }]));
  const ok = { status: 'ok', detail: 'valid for 60 days, Sat 6 Mar 2027', validTo: at(60) };
  const dmarcNone = 'v=DMARC1; p=none; rua=mailto:rua@example.test';
  const dmarcQ = 'v=DMARC1; p=quarantine; rua=mailto:rua@example.test';

  it('the first run saves the records and sends one quiet note', () => {
    const d = decide(null, { records: recs({ '_dmarc.example.test TXT': [dmarcNone] }), certs: { 'example.test': ok } }, T0);
    assert.equal(d.baseline, true);
    const m = messages(d);
    assert.equal(m.length, 1);
    assert.equal(m[0].title, 'Domain check: starting point saved');
    assert.equal(m[0].priority, 'low');
    assert.match(m[0].body, /^1 DNS records and 1 certificates saved\./);
    assert.deepEqual(d.state.records, { '_dmarc.example.test TXT': [dmarcNone] });
  });
  it('a changed DMARC record alerts, with the old and new values', () => {
    const prev = decide(null, { records: recs({ '_dmarc.example.test TXT': [dmarcNone], 'example.test A': ['192.0.2.10'] }), certs: {} }, T0).state;
    const d = decide(prev, { records: recs({ '_dmarc.example.test TXT': [dmarcQ], 'example.test A': ['192.0.2.10'] }), certs: {} }, T1);
    const [m] = messages(d);
    assert.equal(m.title, 'DNS changed: _dmarc.example.test TXT');
    assert.equal(m.priority, 'high');
    assert.match(m.body, /^_dmarc\.example\.test TXT\nwas: v=DMARC1; p=none; rua=mailto:rua@example\.test\nnow: v=DMARC1; p=quarantine;/);
    assert.match(m.body, /If you made this change, you can ignore this\. If not, check the DNS/);
    assert.deepEqual(messages(decide(d.state, { records: recs({ '_dmarc.example.test TXT': [dmarcQ], 'example.test A': ['192.0.2.10'] }), certs: {} }, T1)), []);
  });
  it('a removed record alerts; a lookup that failed keeps the saved value and does not alert', () => {
    const prev = { records: { 'example.test A': ['192.0.2.10'], 'example.test MX': ['10 mx.example'] }, certs: {} };
    const d = decide(prev, { records: recs({ 'example.test A': [], 'example.test MX': 'ETIMEOUT' }), certs: {} }, T1);
    assert.deepEqual(d.changes.map((c) => c.key), ['example.test A']);
    assert.match(messages(d)[0].body, /now: \(none\)/);
    assert.deepEqual(d.state.records['example.test MX'], ['10 mx.example']);
  });
  it('certificates alert when their status changes, and say when they are fine again', () => {
    const expiring = { status: 'expiring', detail: 'runs out in 10 days, Fri 15 Jan 2027', validTo: at(10) };
    const first = decide(null, { records: {}, certs: { 'example.test': expiring, 'shop.example.test': ok } }, T0);
    const m = messages(first).find((x) => x.title.startsWith('Certificate'));
    assert.equal(m.title, 'Certificate problem: example.test');
    assert.equal(m.priority, 'default');
    assert.match(m.body, /^example\.test: runs out in 10 days, Fri 15 Jan 2027\./);
    const same = decide(first.state, { records: {}, certs: { 'example.test': expiring, 'shop.example.test': ok } }, T1);
    assert.deepEqual(messages(same), []);
    const away = decide(same.state, { records: {}, certs: { 'example.test': { status: 'unreachable', detail: 'connection refused' }, 'shop.example.test': ok } }, T1);
    assert.deepEqual(messages(away), []);
    assert.equal(away.state.certs['example.test'].status, 'expiring');
    const renewed = decide(away.state, { records: {}, certs: { 'example.test': ok, 'shop.example.test': ok } }, T1);
    const [r] = messages(renewed);
    assert.equal(r.title, 'Certificate OK again: example.test');
    assert.equal(r.priority, 'low');
    const broken = decide(renewed.state, { records: {}, certs: { 'example.test': ok, 'shop.example.test': { status: 'invalid', detail: 'the certificate is for a different address' } } }, T1);
    assert.equal(messages(broken)[0].priority, 'high');
  });
});

describe('run', () => {
  const tmpState = () => join(mkdtempSync(join(tmpdir(), 'domains-')), 'state.json');
  const inspect = (map = {}) => async (host) => map[host] ?? goodCert;
  const ntfy = (status = 200) => {
    const posts = [];
    return { posts, fetchImpl: async (url, init) => { posts.push({ url: String(url), title: init.headers.Title, body: init.body, priority: init.headers.Priority }); return new Response('{}', { status }); } };
  };
  const go = ({ dns = DNS_TABLE(), ...opts }) => run({
    config: CONFIG, topic: 'test-topic', now: NOW, sleep: noSleep, log: () => {}, inspect: inspect(),
    resolver: fakeResolver(dns), confirmResolver: fakeResolver(dns), ...opts,
  });

  it('saves a starting point on the first run, alerts once on a DMARC change, then stays quiet', async () => {
    const stateFile = tmpState();
    const web = ntfy();
    assert.equal(await go({ stateFile, fetchImpl: web.fetchImpl }), 0);
    assert.deepEqual(web.posts.map((p) => p.title), ['Domain check: starting point saved']);
    assert.ok(existsSync(stateFile));
    assert.equal(await go({ stateFile, dns: DNS_TABLE(DMARC_QUARANTINE), fetchImpl: web.fetchImpl }), 0);
    assert.equal(web.posts.length, 2);
    assert.equal(web.posts[1].title, 'DNS changed: _dmarc.example.test TXT');
    assert.equal(web.posts[1].priority, 'high');
    assert.equal(web.posts[1].url, 'https://ntfy.sh/test-topic');
    assert.equal(await go({ stateFile, dns: DNS_TABLE(DMARC_QUARANTINE), fetchImpl: web.fetchImpl }), 0);
    assert.equal(web.posts.length, 2);
  });

  it('a change only one DNS server reports is not an alert until both agree; two days of that alert once as "stuck"', async () => {
    const stateFile = tmpState();
    const web = ntfy();
    await go({ stateFile, fetchImpl: web.fetchImpl });
    const lines = [];
    assert.equal(await go({ stateFile, resolver: fakeResolver(DNS_TABLE(DMARC_QUARANTINE)), confirmResolver: fakeResolver(DNS_TABLE()), fetchImpl: web.fetchImpl, log: (l) => lines.push(l) }), 0);
    assert.equal(web.posts.length, 1, 'only the first-run note');
    assert.ok(lines.some((l) => /_dmarc\.example\.test TXT: not read \(the two DNS servers disagree/.test(l)));
    assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).records['_dmarc.example.test TXT'], ['v=DMARC1; p=none; rua=mailto:rua@example.test']);
    const gone = { ...DNS_TABLE(), '_dmarc.example.test TXT': 'ENOTFOUND' };
    await go({ stateFile, resolver: fakeResolver(gone), confirmResolver: fakeResolver(DNS_TABLE()), fetchImpl: web.fetchImpl });
    assert.equal(web.posts.length, 2, 'the second day it still cannot be checked');
    assert.equal(web.posts[1].title, 'DNS check stuck: _dmarc.example.test TXT');
    assert.match(web.posts[1].body, /_dmarc\.example\.test TXT: the two DNS servers disagree, checking again next run \(since Tue 5 Jan 2027\)/);
    assert.equal(web.posts[1].priority, 'default');
    await go({ stateFile, resolver: fakeResolver(gone), confirmResolver: fakeResolver(DNS_TABLE()), fetchImpl: web.fetchImpl });
    assert.equal(web.posts.length, 2, '"stuck" is said once, not every day');
    await go({ stateFile, dns: gone, fetchImpl: web.fetchImpl });
    assert.equal(web.posts[2].title, 'DNS changed: _dmarc.example.test TXT');
    assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).failing, {}, 'read normally again, so nothing is stuck');
  });

  it('stops looking things up when it runs out of time, and keeps the saved values', async () => {
    const stateFile = tmpState();
    await go({ stateFile, fetchImpl: ntfy().fetchImpl });
    let t = 0;
    const lines = [];
    const web = ntfy();
    assert.equal(await go({ stateFile, dns: DNS_TABLE(DMARC_QUARANTINE), config: { ...CONFIG, maxSeconds: 3 }, clock: () => (t += 1000), fetchImpl: web.fetchImpl, log: (l) => lines.push(l) }), 0);
    assert.ok(lines.some((l) => /not read \(time limit reached\)/.test(l)));
    assert.equal(web.posts.length, 0, 'the DMARC record was not reached in time, so no alert yet');
  });

  it('a certificate that keeps not renewing alerts at 14, 7 and 2 days left, then when it is renewed', async () => {
    const stateFile = tmpState();
    const web = ntfy();
    const cert = (days) => ({ ...goodCert, validFrom: at(days - 90), validTo: at(days) });
    for (const days of [20, 13, 12, 6, 5, 1, 89]) {
      assert.equal(await go({ stateFile, fetchImpl: web.fetchImpl, inspect: inspect({ 'shop.example.test': cert(days) }) }), 0);
    }
    assert.deepEqual(web.posts.map((p) => `${p.title} [${p.priority}]`), [
      'Domain check: starting point saved [low]',
      'Certificate problem: shop.example.test [default]',
      'Certificate problem: shop.example.test [high]',
      'Certificate problem: shop.example.test [high]',
      'Certificate OK again: shop.example.test [low]',
    ]);
    assert.match(web.posts[3].body, /shop\.example\.test: runs out in 1 day, Wed 6 Jan 2027\./);
  });

  it('a certificate with 10 days left alerts on the first run', async () => {
    const web = ntfy();
    const tenDays = { ...goodCert, validFrom: at(-80), validTo: at(10) };
    assert.equal(await go({ stateFile: tmpState(), fetchImpl: web.fetchImpl, inspect: inspect({ 'shop.example.test': tenDays }) }), 0);
    assert.deepEqual(web.posts.map((p) => p.title), ['Domain check: starting point saved', 'Certificate problem: shop.example.test']);
  });

  it('fails without saving, and says why on the phone, when every DNS lookup fails', async () => {
    const stateFile = tmpState();
    const all = Object.fromEntries(['example.test A', 'example.test AAAA', 'example.test MX', 'example.test TXT', '_dmarc.example.test TXT', 'www.example.test CNAME', 'www.example.test A', 'www.example.test AAAA', 'shop.example.test CNAME', 'shop.example.test A'].map((k) => [k, 'ECONNREFUSED']));
    const lines = [];
    const web = ntfy();
    assert.equal(await go({ stateFile, dns: all, fetchImpl: web.fetchImpl, log: (l) => lines.push(l) }), 1);
    assert.equal(existsSync(stateFile), false);
    assert.ok(lines.some((l) => l.startsWith('::error::Every DNS lookup failed')));
    assert.deepEqual(web.posts.map((p) => [p.title, p.priority]), [['Domain check could not run', 'low']]);
  });

  it('if the alert cannot be sent, the run fails and keeps the old state to try again', async () => {
    const stateFile = tmpState();
    const web = ntfy();
    await go({ stateFile, fetchImpl: web.fetchImpl });
    const saved = readFileSync(stateFile, 'utf8');
    assert.equal(await go({ stateFile, dns: DNS_TABLE(DMARC_QUARANTINE), fetchImpl: ntfy(429).fetchImpl }), 1);
    assert.equal(readFileSync(stateFile, 'utf8'), saved);
  });

  it('without the topic secret it checks and logs, but sends and saves nothing', async () => {
    const stateFile = tmpState();
    const web = ntfy();
    const lines = [];
    assert.equal(await go({ stateFile, topic: '', fetchImpl: web.fetchImpl, log: (l) => lines.push(l) }), 0);
    assert.equal(web.posts.length, 0);
    assert.equal(existsSync(stateFile), false);
    assert.ok(lines.some((l) => l.includes('NTFY_TOPIC is not set')));
  });

  it('never prints the topic', async () => {
    const stateFile = tmpState();
    writeFileSync(stateFile, JSON.stringify({ version: 1, records: { '_dmarc.example.test TXT': ['old'] }, certs: {} }));
    const lines = [];
    await go({ stateFile, topic: 'secret-topic-123', fetchImpl: ntfy().fetchImpl, log: (l) => lines.push(l) });
    assert.ok(lines.some((l) => l.startsWith('Sent: DNS changed')));
    assert.ok(!lines.join('\n').includes('secret-topic-123'));
  });
});

describe('settings', () => {
  it('domains.json is valid', () => {
    const c = JSON.parse(readFileSync('domains.json', 'utf8'));
    const host = /^(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9])?\.)+[a-z]{2,}$/;
    assert.ok(c.certificates.length >= 1);
    for (const h of c.certificates) assert.match(h, host);
    assert.ok(c.warnDays >= 1 && c.warnDays <= 60);
    const names = new Set();
    for (const { name, types } of c.dns) {
      assert.match(name, host);
      assert.ok(!names.has(name), `duplicate ${name}`);
      names.add(name);
      assert.ok(types.length >= 1);
      for (const t of types) assert.ok(RECORD_TYPES.includes(t), `${name}: unknown type ${t}`);
    }
    for (const ip of c.resolvers) assert.ok(net.isIP(ip), ip);
  });
});
