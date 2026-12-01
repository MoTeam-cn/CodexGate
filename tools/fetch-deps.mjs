#!/usr/bin/env node
/**
 * 无 npm 环境下的最小装包脚本（应急用）。
 * 本机没有 npm、或 npm 被沙箱拦住时，直接从 registry 拉 tarball 解到 node_modules。
 * 只处理 dependencies（跳过 optionalDependencies / peerDependencies），做扁平安装。
 * 注意：带原生二进制的包（esbuild / rollup 等）不保证可用，前端构建仍建议用真 npm。
 *
 * 用法：node tools/fetch-deps.mjs [--dir apps] [--only fastify] [--include @vue/compiler-sfc]
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
}
const DIR = path.resolve(ROOT, arg("--dir", "apps"));
const ONLY = arg("--only", "");
const INCLUDE = arg("--include", "").split(",").map((s) => s.trim()).filter(Boolean);

const REG = "https://registry.npmjs.org";
const installed = new Map();
const queue = [];

function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v).trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? "" };
}
function cmp(a, b) {
  const x = parse(a), y = parse(b);
  if (!x || !y) return 0;
  if (x.major !== y.major) return x.major - y.major;
  if (x.minor !== y.minor) return x.minor - y.minor;
  if (x.patch !== y.patch) return x.patch - y.patch;
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}
function pad(v) {
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(v).trim());
  if (!m) return null;
  return m[1] + "." + (m[2] ?? "0") + "." + (m[3] ?? "0");
}
function satisfiesOne(version, clause) {
  if (!clause || clause === "*" || clause === "x" || clause === "latest") return true;
  /* 处理 1.x / 1.2.x 这类通配 */
  const wild = /^(\^|~|>=|>|<=|<|=)?\s*v?(\d+)(?:\.(\d+|x))?(?:\.(\d+|x))?$/.exec(clause);
  if (!wild) return true;
  const op = wild[1] || "=";
  const major = Number(wild[2]);
  const minorRaw = wild[3];
  const patchRaw = wild[4];
  const hasMinor = minorRaw !== undefined && minorRaw !== "x";
  const hasPatch = patchRaw !== undefined && patchRaw !== "x";
  const base = major + "." + (hasMinor ? minorRaw : "0") + "." + (hasPatch ? patchRaw : "0");
  const v = parse(version);
  if (!v) return false;
  const c = cmp(version, base);
  switch (op) {
    case "^":
      if (c < 0) return false;
      if (major > 0) return v.major === major;
      if (hasMinor && Number(minorRaw) > 0) return v.major === 0 && v.minor === Number(minorRaw);
      if (hasMinor) return v.major === 0 && v.minor === 0 && (hasPatch ? v.patch === Number(patchRaw) : true);
      return v.major === 0;
    case "~":
      if (c < 0) return false;
      if (!hasMinor) return v.major === major;
      return v.major === major && v.minor === Number(minorRaw);
    case ">=": return c >= 0;
    case ">": return c > 0;
    case "<=": return c <= 0;
    case "<": return c < 0;
    default: return hasPatch ? c === 0 : c >= 0 && v.major === major && (!hasMinor || v.minor === Number(minorRaw));
  }
}
/* 支持 "A || B" 与空格分隔的 AND 条件 */
function satisfies(version, range) {
  const r = String(range || "*").trim();
  if (!r || r === "*" || r === "latest") return true;
  return r.split("||").some((part) => {
    const conds = part.trim().split(/\s+/).filter(Boolean);
    if (!conds.length) return true;
    return conds.every((c) => satisfiesOne(version, c));
  });
}

function readString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}
function extractTgz(tgz, destDir) {
  const tar = zlib.gunzipSync(tgz);
  let offset = 0;
  let paxPath = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    const name = readString(header, 0, 100);
    if (!name) { offset += 512; continue; }
    const sizeField = readString(header, 124, 12).trim();
    const size = sizeField ? parseInt(sizeField, 8) : 0;
    const type = String.fromCharCode(header[156] || 48);
    const prefix = readString(header, 345, 155);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === "x" || type === "g") {
      const m = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(data.toString("utf8"));
      if (m) paxPath = m[1];
      continue;
    }
    let entry = paxPath || (prefix ? prefix + "/" + name : name);
    paxPath = null;
    entry = entry.replace(/^[^/]+\//, "");
    if (!entry) continue;
    const target = path.join(destDir, entry);
    if (!target.startsWith(destDir)) continue;
    if (type === "5") { fs.mkdirSync(target, { recursive: true }); continue; }
    if (type !== "0" && type !== "\0" && type !== "7") continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}

async function pickVersion(name, range) {
  const latestRes = await fetch(REG + "/" + name.replace("/", "%2f") + "/latest");
  if (latestRes.ok) {
    const j = await latestRes.json();
    if (satisfies(j.version, range)) return { version: j.version, deps: j.dependencies || {} };
  }
  const full = await fetch(REG + "/" + name.replace("/", "%2f"));
  if (!full.ok) throw new Error("registry miss " + name);
  const doc = await full.json();
  const versions = Object.keys(doc.versions || {});
  const ok = versions.filter((v) => satisfies(v, range)).sort(cmp);
  const version = ok[ok.length - 1];
  if (!version) throw new Error("no version for " + name + "@" + range);
  return { version, deps: doc.versions[version].dependencies || {} };
}

async function ensure(name, range, parent) {
  if (installed.has(name)) return;
  installed.set(name, "pending");
  try {
    const { version, deps } = await pickVersion(name, range);
    installed.set(name, version);
    const base = name.includes("/") ? name.split("/")[1] : name;
    const url = REG + "/" + name.replace("/", "%2f") + "/-/" + base + "-" + version + ".tgz";
    const res = await fetch(url);
    if (!res.ok) throw new Error("tarball fail " + url + " " + res.status);
    const tgz = Buffer.from(await res.arrayBuffer());
    const dest = path.join(DIR, "node_modules", name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    extractTgz(tgz, dest);
    console.log("  + " + name + "@" + version + " (" + Math.round(tgz.length / 1024) + "KB" + (parent ? " ← " + parent : "") + ")");
    for (const [dep, depRange] of Object.entries(deps)) {
      if (!installed.has(dep)) queue.push(ensure(dep, depRange, name));
    }
  } catch (e) {
    installed.delete(name);
    console.error("  ! " + name + ": " + e.message);
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(DIR, "package.json"), "utf8"));
const targets = Object.entries(pkg.dependencies || {}).filter(([n]) => !ONLY || n === ONLY);
console.log("安装到 " + path.join(DIR, "node_modules"));
for (const [name, range] of targets) queue.push(ensure(name, range, null));
for (const name of INCLUDE) queue.push(ensure(name, "latest", null));
/* 依赖是边装边长出来的队列，必须循环排空 */
let batch = queue.splice(0);
while (batch.length) {
  await Promise.all(batch);
  batch = queue.splice(0);
}
console.log("完成：" + [...installed.entries()].filter(([, v]) => v !== "pending").length + " 个包");
