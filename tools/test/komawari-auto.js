/* 自動コマ組の試し（2026-12-22）
   ルールを足したり重みを変えたりしたら、これを流して前と比べる。

   使い方（リポジトリの外に置いたデータを渡す。生徒・先生のデータは絶対にリポジトリに入れない）:
     node tools/test/komawari-auto.js --kv <kv_koma.json> [--extra <ほかのキー.json>] [--manual <手直し版の生徒名簿.csv>]
       [--groups '{"前期|3":"9017306",...}'] [--pen '{"cont":300}']

   --kv      スプシ「塾ツール同期用」の sync_kv_koma を tools/test/parsekv.py で JSON にしたもの
   --extra   ほかのツールのキー（成績 gradeTracker_*、アンケート survey_* など）を {キー:文字列} でまとめたもの。
             成績・アンケートが無いと「成績が上がった先生」「新人40点」のルールは効かない
   --manual  社内システムから出した生徒名簿CSV（Shift_JISのまま可）。手直し版として比べる
   --groups  手直し版の集団の先生（CSVには出ないので手で渡す）。{"期|限":"先生番号"}
   --pen     重みを試しに変える

   出すもの：
     ・自動の結果（待機・イレギュラーリストの行数と中身・チェック・体験生・小6・成績が上がった先生）
     ・手直し版があれば同じ数字
     ・先の場面の試し（ここが落ちたら直す）：
         A. 次の学期の名簿が入っても、前の学期のテストは前の学期の担当に結びつくか
         B. 成績・アンケートのデータが無くても止まらずに組めるか
         C. 通常の自動コマ組で、前の学期と同じ先生のコマが減らないか・合わない先生が担当にならないか
            （--extra に名簿の棚 juku_roster_v1 と juku_roster_mark_v1 を入れたときだけ）
   ページのエラーか、先の場面の試しが1つでも落ちたら終了コード1。 */
const path = require('path'), fs = require('fs'), cp = require('child_process');
const PW = process.env.PLAYWRIGHT || '/home/claude/.npm-global/lib/node_modules/playwright';
const { chromium } = require(PW);
const ROOT = path.resolve(__dirname, '..', '..');

const arg = k => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; };
if (!arg('kv')) { console.error('--kv が必要です'); process.exit(2); }
const kv = JSON.parse(fs.readFileSync(arg('kv'), 'utf8'));
const extra = arg('extra') ? JSON.parse(fs.readFileSync(arg('extra'), 'utf8')) : {};
let manual = null;
if (arg('manual')) {
  const buf = fs.readFileSync(arg('manual'));
  try { manual = new TextDecoder('shift_jis', { fatal: true }).decode(buf); } catch (e) { manual = buf.toString('utf8'); }
}
const groups = arg('groups') ? JSON.parse(arg('groups')) : null;
const pen = arg('pen') ? JSON.parse(arg('pen')) : {};

const PORT = 8790 + Math.floor(Math.random() * 100);
const srv = cp.spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ページの中で使う：結果の数字をまとめる */
function measure() {
  const get = k => k.teacherId;
  const tray = {}; komas.filter(k => !get(k)).forEach(k => tray[k.period] = (tray[k.period] || 0) + 1);
  const irr = {}; errors.forEach(e => irr[e.type] = (irr[e.type] || 0) + 1);
  const chk = {}; checks.forEach(c => chk[c.type] = (chk[c.type] || 0) + 1);
  let trial = 0, trialGood = 0, trialStaff = 0, six = 0, sixLong = 0, sixColor = 0;
  komas.forEach(k => { const t = get(k); if (!t) return; const s = students[k.sid];
    if (taikenOf(k.sid) === 'o') { trial++; if (STAFF.has(t) || tIsColor(t) || TRIAL_OK.has(t)) trialGood++; if (STAFF.has(t)) trialStaff++; }
    if (nG(s.grade) === '小6') { six++; if (teacherById[t].terms >= 6) sixLong++; if (STAFF.has(t) || tIsColor(t)) sixColor++; } });
  const TB = buildTrust(); let tn = 0, tAvail = 0, tOk = 0;
  komas.forEach(k => { const tr = TB.map[k.sid + '|' + core5(k.subject)]; if (!tr) return; tn++;
    const avail = kShiftKnown(tr.tid) ? kShiftHas(tr.tid, k.period, k.limitNo) : false; if (avail) { tAvail++; if (get(k) === tr.tid) tOk++; } });
  return { tray, irregularLines: errors.length, irregular: irr, checks: chk,
    trial: trialGood + '/' + trial + '（スタッフ ' + trialStaff + '）', six: { n: six, long: sixLong, staffColor: sixColor },
    trust: { term: TB.term, pairs: TB.nUp, survey: TB.nSv, komas: tn, teacherThere: tAvail, sameTeacher: tOk } };
}

(async () => {
  await sleep(1200);
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1300, height: 900 } });
  const pageErrors = []; p.on('pageerror', x => pageErrors.push(x.message)); p.on('dialog', d => d.accept());
  const load = async (keys) => {
    await p.goto(`http://127.0.0.1:${PORT}/komawari.html`); await sleep(2000);
    /* 新しいブラウザで開くので、スプシの接続先は入っていない＝同期はしない */
    await p.evaluate(keys => { for (const k in keys) JUKU_LS.setItem(k, keys[k]); JUKU_LS.setItem('komawari_mode_v1', 'kou'); }, keys);
    await sleep(2500); await p.reload(); await sleep(3000);
    await p.evaluate(() => { if (MODE !== 'kou') switchMode('kou'); }); await sleep(800);
  };
  const keys = {}; for (const k in kv) if (typeof kv[k].v === 'string') keys[k] = kv[k].v; Object.assign(keys, extra);
  await load(keys);
  await p.evaluate(m => { window.__measure = eval('(' + m + ')'); }, measure.toString());

  const out = {};
  const r = await p.evaluate(({ manual, groups, pen }) => {
    const res = {};
    if (manual) { curStudentCsv = manual; if (curTeacherCsv) buildTeachersFromCSV(curTeacherCsv); rebuildAll(true); }
    if (groups) groupClasses.filter(groupInMode).forEach(g => { g.teacherId = groups[g.period + '|' + g.limitNo] || null; });
    computeErrors(); computeChecks();
    const man = {}; komas.forEach(k => man[k.kid] = k.teacherId);
    if (manual) res.manual = __measure();
    const pen0 = JSON.parse(JSON.stringify(PEN));
    for (const k in pen) { if (typeof pen[k] === 'object') Object.assign(PEN[k], pen[k]); else PEN[k] = pen[k]; }
    komas.forEach(k => k.teacherId = null); groupClasses.filter(groupInMode).forEach(g => g.teacherId = null);
    const t0 = Date.now(); prioAuto(); res.ms = Date.now() - t0; try { closeModal(); } catch (e) {}
    res.auto = __measure();
    res.autoIrregular = errors.map(e => e.type + '：' + (e.msg || students[e.sid] && students[e.sid].name + ' ' + (e.subject || '')));
    if (manual) { let same = 0; komas.forEach(k => { if (k.teacherId && k.teacherId === man[k.kid]) same++; }); res.sameAsManual = same + '/' + komas.length; }
    Object.assign(PEN, pen0);
    return res;
  }, { manual, groups, pen });
  Object.assign(out, r);

  /* 先の場面 A：次の学期の名簿（先生を全員入れ替えたもの）を足しても、結びつく先生が変わらないか */
  const fails = [];
  const A = await p.evaluate(() => {
    const before = JSON.stringify(buildTrust().map);
    const raw = LS.get('gradeTracker_rosterByTerm_v1'); if (!raw) return { skip: '成績ツールの学期ごとの担当が無い' };
    const rb = JSON.parse(raw); const ts = Object.keys(rb.tantou || {}); if (!ts.length) return { skip: '学期ごとの担当が空' };
    const last = ts.sort().pop(); const m = last.match(/(\d{4})年度(\d)学期/); if (!m) return { skip: '学期名が読めない' };
    const next = +m[2] >= 3 ? (+m[1] + 1) + '年度1学期' : m[1] + '年度' + (+m[2] + 1) + '学期';
    const other = teachers.find(t => !RETIRE.has(t.id)); const sur = other.name.split(/[\s　]/)[0];
    rb.tantou[next] = {}; Object.entries(rb.tantou[last]).forEach(([sid, subs]) => { rb.tantou[next][sid] = {}; Object.keys(subs).forEach(s => rb.tantou[next][sid][s] = sur); });
    const orig = raw; LS.set('gradeTracker_rosterByTerm_v1', JSON.stringify(rb)); LINK.loaded = false; loadLinkData();
    const after = JSON.stringify(buildTrust().map);
    LS.set('gradeTracker_rosterByTerm_v1', orig); LINK.loaded = false; loadLinkData();
    return { next, same: before === after };
  });
  out.scenarioA = A; if (!A.skip && !A.same) fails.push('A：次の学期の名簿を入れると、成績が上がった先生の結びつきが変わる');

  /* 先の場面 B：成績・アンケートが無くても組めるか */
  const noData = {}; for (const k in keys) if (!/^gradeTracker_|^survey_/.test(k)) noData[k] = keys[k];
  await p.evaluate(() => { for (let i = JUKU_LS.length - 1; i >= 0; i--) { const k = JUKU_LS.key(i); if (/^gradeTracker_|^survey_/.test(k)) JUKU_LS.removeItem(k); } });
  await sleep(1500); await p.reload(); await sleep(3000);
  const B = await p.evaluate(() => { try { if (MODE !== 'kou') switchMode('kou'); const log = prioAuto(); try { closeModal(); } catch (e) {} return { ok: true, tray: komas.filter(k => !k.teacherId).length }; } catch (e) { return { ok: false, err: String(e) }; } });
  out.scenarioB = B; if (!B.ok) fails.push('B：成績・アンケートが無いと止まる：' + B.err);

  /* 先の場面 C：通常コマの継続。前の学期の生徒名簿が棚（--extra の juku_roster_v1）にあるときだけ。
     自動コマ組をしても「前の学期と同じ先生」のコマが、押す前より減らないか／合わない先生が担当になっていないか */
  await load(keys);
  const C = await p.evaluate(() => { try { switchMode('tsu'); contCache = null; const has = komas.filter(k => contOf(k)); if (!has.length) return { skip: '前の学期の名簿が棚に無い' };
    const same = () => komas.filter(k => { const c = contOf(k); return c && c[k.teacherId]; }).length;
    const before = same(), tray0 = komas.filter(k => !k.teacherId).length; prioAuto(); try { closeModal(); } catch (e) {}
    return { terms: contCache.terms, has: has.length, before, after: same(), tray: tray0 + '→' + komas.filter(k => !k.teacherId).length, ng: komas.filter(k => ngOf(k.sid, k.teacherId)).length, irregular: errors.length }; } catch (e) { return { err: String(e) }; } });
  out.scenarioC = C; if (C.err) fails.push('C：通常の自動コマ組が止まる：' + C.err); else if (!C.skip) { if (C.after < C.before) fails.push('C：前の学期と同じ先生のコマが ' + C.before + '→' + C.after + ' に減った'); if (C.ng) fails.push('C：合わない先生が担当になっている'); }

  out.pageErrors = pageErrors; out.fails = fails;
  console.log(JSON.stringify(out, null, 1));
  await b.close(); srv.kill();
  process.exit(pageErrors.length || fails.length ? 1 : 0);
})().catch(e => { console.error(e); srv.kill(); process.exit(1); });
