import { probe } from "./probe.js";
const o = await probe();
for (const [k,v] of Object.entries(o.r).sort()) console.log(k.padEnd(20), String(v.s).padEnd(4), v.real?"REAL":"no  ", v.ms+"ms", v.b.replace(/\s+/g," ").slice(0,70));
