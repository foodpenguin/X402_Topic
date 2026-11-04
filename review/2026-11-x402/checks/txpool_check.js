const tp = require(require("path").join(__dirname, "../../../Backend/sdk/common/txpool.js"));
const P = { bumpAfterMs: 1000, maxRejections: 2, abandonMarginSec: 900, absentRecheckMs: 100, replacedGraceMs: 100, rebroadcastMs: 10 };
let rec = tp.newRecord({ nonce: 5, hash: "0xa", raw: "0x01", fees: { type: 2, maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }, signedAt: 0, settleBy: 10000 });
const log = (n, x) => console.log(n, JSON.stringify(x.action, (k,v)=>typeof v==="bigint"?v.toString():v));
// R2: first round -> rebroadcast
let o = tp.step(rec, { now: 0, nonce: 5, receipt: null, receiptsKnown: true, broadcast: null, created: false, chainNow: 1 }, P); log("R2 first", o);
// accepted -> after bumpAfterMs need market then bump
rec = tp.recordBroadcast(rec, "0xa", "accepted", 0);
o = tp.step(rec, { now: 2000, nonce: 5, receipt: null, receiptsKnown: true, broadcast: { hash: "0xa", result: "accepted" }, created: false }, P); log("R1 bump need", o);
o = tp.step(rec, { now: 2000, nonce: 5, receipt: null, receiptsKnown: true, broadcast: { hash: "0xa", result: "accepted" }, created: false, market: { maxFeePerGas: 50n, maxPriorityFeePerGas: 1n } }, P); log("R1 bump", o);
// accepted record: deadline not passed -> not abandoned even with rejections
let r2 = { ...rec, rejections: 10 };
o = tp.step(r2, { now: 3000, nonce: 5, receipt: null, receiptsKnown: true, broadcast: null, created: false, chainNow: 9999 }, { ...P, bump: false, rebroadcast: false }); log("R4 accepted before deadline", o);
o = tp.step(r2, { now: 3000, nonce: 5, receipt: null, receiptsKnown: true, broadcast: null, created: false, chainNow: 10001 }, { ...P, bump: false, rebroadcast: false }); log("R4 accepted after deadline", o);
// never accepted: rejected twice -> need pool; two checks
let r3 = tp.newRecord({ nonce: 5, hash: "0xb", raw: "0x02", fees: { type: 2, maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }, signedAt: 0, settleBy: 100000 });
r3 = tp.recordBroadcast(tp.recordBroadcast(r3, "0xb", "rejected", 0), "0xb", "rejected", 1);
o = tp.step(r3, { now: 10, nonce: 5, receipt: null, receiptsKnown: true, broadcast: null, created: false, chainNow: 1 }, P); log("R4 need pool", o);
o = tp.step(r3, { now: 10, nonce: 5, receipt: null, receiptsKnown: true, broadcast: null, created: false, chainNow: 1, pool: { "0xb": false } }, P); log("R4 first absent", o, o.record.absentSince);
console.log(" absentSince", o.record.absentSince);
o = tp.step(o.record, { now: 200, nonce: 5, receipt: null, receiptsKnown: true, broadcast: null, created: false, chainNow: 1, pool: { "0xb": false } }, P); log("R4 second absent", o);
// receiptsKnown false -> no abandon
o = tp.step({ ...r3, absentSince: 10 }, { now: 200, nonce: 5, receipt: null, receiptsKnown: false, broadcast: null, created: false, chainNow: 1, pool: { "0xb": false } }, P); log("R4 receipts unknown", o);
// R5
o = tp.step(rec, { now: 0, nonce: 6, receipt: null, receiptsKnown: true, broadcast: null, created: false }, P); log("R5 first", o);
o = tp.step(o.record, { now: 150, nonce: 6, receipt: null, receiptsKnown: true, broadcast: null, created: false }, P); log("R5 after grace", o);
// U-5: insufficient funds only -> no bump
let r4 = tp.newRecord({ nonce: 5, hash: "0xc", raw: "0x03", fees: { type: 2, maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }, signedAt: 0, settleBy: 100000 });
r4 = tp.recordBroadcast(r4, "0xc", "insufficient-funds", 0);
o = tp.step(r4, { now: 1e7, nonce: 5, receipt: null, receiptsKnown: true, broadcast: null, created: false, chainNow: 1 }, { ...P, rebroadcast: false }); log("U5 no bump", o);
// cap reached
let r5 = tp.newRecord({ nonce: 5, hash: "0xd", raw: "0x04", fees: { type: 2, maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }, signedAt: 0, settleBy: 100000 });
r5 = tp.addVersion(tp.recordBroadcast(r5, "0xd", "accepted", 0), { hash: "0xe", raw: "0x05", fees: { type: 2, maxFeePerGas: 495n, maxPriorityFeePerGas: 50n }, signedAt: 1 });
o = tp.step(r5, { now: 1e7, nonce: 5, receipt: null, receiptsKnown: true, broadcast: null, created: false, chainNow: 1 }, { ...P, rebroadcast: false, maxFeeMultiplier: 5 }); log("R1 cap", o); console.log(" alerts", JSON.stringify(o.alerts.map(a=>a.type)));
// classification
for (const m of ["replacement transaction underpriced","transaction underpriced","already known","nonce too low: next nonce 3, tx nonce 2","insufficient funds for gas * price + value","exceeds block gas limit","max fee per gas less than block base fee","txpool is full","ECONNRESET","weird"]) console.log(" cls", m, "->", tp.classifyBroadcastError(new Error(m)));
