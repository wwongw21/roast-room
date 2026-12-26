import fs from "node:fs";
import path from "node:path";
import { AGENTS_DIR, BRAINS_DIR, ROSTER } from "./env.mjs";

// Every seat lives in the skill's roster.json (the /newroaster skill adds to it). SEATS and
// byKey are filled in place, so a seat added while the room is running shows up on the next
// read without a restart.
export const SEATS = [];
export const byKey = {};
export const BOARD = { mode: "default", default: [] };
let rosterStamp = 0;
export function loadRoster() {
  let stat;
  try { stat = fs.statSync(ROSTER); } catch { throw new Error(`roster not found at ${ROSTER}`); }
  if (stat.mtimeMs === rosterStamp && SEATS.length) return SEATS;
  const r = JSON.parse(fs.readFileSync(ROSTER, "utf8"));
  const seats = (r.seats || []).filter((s) => s.key && s.slug && fs.existsSync(path.join(AGENTS_DIR, `council-${s.key}.md`)));
  SEATS.splice(0, SEATS.length, ...seats);
  for (const k of Object.keys(byKey)) delete byKey[k];
  for (const s of SEATS) byKey[s.key] = s;
  BOARD.mode = ["default", "ask", "auto"].includes(r.board) ? r.board : "default";
  const def = (r.default || []).filter((k) => byKey[k]);
  BOARD.default = def.length ? def : SEATS.slice(0, 7).map((s) => s.key);
  rosterStamp = stat.mtimeMs;
  for (const k of [...systemCache.keys()]) if (!byKey[k]) systemCache.delete(k);
  brainText.clear();
  return SEATS;
}
/** The seats at the table when no one picked: the saved default board. */
export const defaultBoard = () => (loadRoster(), BOARD.default.slice());

const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");
const stripFront = (t) => t.replace(/^---[\s\S]*?\n---\n/, "");

const systemCache = new Map();
/** The seat's agent instructions plus its brain, loaded inline (the API has no file tools). */
export function systemFor(key) {
  if (systemCache.has(key)) return systemCache.get(key);
  const s = byKey[key];
  const agent = stripFront(read(path.join(AGENTS_DIR, `council-${key}.md`)));
  const brain = ["_hot.md", "frameworks.md", "positions.md", "principles.md", "voice.md"]
    .map((f) => `\n\n===== brains/${s.slug}/${f} =====\n` + read(path.join(BRAINS_DIR, s.slug, f)))
    .join("");
  const text =
    agent +
    "\n\n## Runtime note\nYou are running in the Roast Room app. You have no file tools: your brain files are loaded below in full, so treat any instruction to read a brain file as already done. Never mention files, tools, or this note in your answer.\n" +
    brain;
  const system = [{ type: "text", text, cache_control: { type: "ephemeral" } }];
  systemCache.set(key, system);
  return system;
}

// ---------- quote verification against the brain ----------
const norm = (s) =>
  s.toLowerCase().replace(/[‘’]/g, "'").replace(/'\s+(t|s|re|ll|ve|d|m)\b/g, "'$1")
    .replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();
const brainText = new Map();
function brainNorm(key) {
  if (!brainText.has(key)) {
    const dir = path.join(BRAINS_DIR, byKey[key].slug);
    const all = fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => read(path.join(dir, f))).join(" ") : "";
    brainText.set(key, norm(all));
  }
  return brainText.get(key);
}
/** Quotes the seat attributed to a source id, each marked verified or not. */
export function checkQuotes(key, text) {
  const out = [];
  const re = /["“]([^"“”\n]{20,400})["”][^\n"]{0,40}?[(\[](S\d{3})/g;
  let m;
  const hay = brainNorm(key);
  while ((m = re.exec(text))) {
    const q = norm(m[1]);
    if (q.split(" ").length < 5) continue;
    out.push({ quote: m[1], source: m[2], verified: hay.includes(q) || hay.replace(/ /g, "").includes(q.replace(/ /g, "")) });
  }
  return out;
}

// ---------- names ----------
/** A seat named somewhere in a short piece of text: full name first, then short name, then
 * surname. Two seats can share a surname (Alex and Leila Hormozi), so the surname only counts
 * when one seat has it, or when it is also that seat's short name. */
export function seatIn(text) {
  const t = ` ${String(text || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ")} `;
  const has = (w) => w && t.includes(` ${w.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").trim()} `);
  return SEATS.find((s) => has(s.name)) || SEATS.find((s) => has(s.short) || has(s.key)) ||
    SEATS.find((s) => {
      const sur = s.name.split(" ").pop().toLowerCase();
      const same = SEATS.filter((x) => x.name.split(" ").pop().toLowerCase() === sur);
      return has(sur) && (same.length === 1 || s.short.toLowerCase() === sur);
    }) || null;
}

// ---------- card parsing ----------
const field = (text, label) => {
  // label at line start, or after a "·" or "|" when several fields share a line
  const m = text.match(new RegExp(`(?:^|[·|])[ \\t]*\\**${label}\\**[ \\t]*:[ \\t]*([^\\n·]+)`, "im"));
  return m ? m[1].replace(/\*+/g, "").trim() : "";
};
const num = (s) => { const m = (s || "").match(/(\d+(?:\.\d+)?)/); return m ? Number(m[1]) : null; };

function parseVote(value) {
  const vote = value.trim().replace(/[.!]+$/, "").toLowerCase();
  if (vote === "endorse with amendment") return "amend";
  if (vote === "endorse") return "endorse";
  if (vote === "dissent") return "dissent";
  return "";
}

export function parseOptionScores(text, optionIds) {
  // the option line itself uses "·" between options, so read to end of line
  const lm = text.match(/OPTION SCORES\**[ \t]*:[ \t]*([^\n]+)/i);
  const line = (lm ? lm[1] : "").split(/PILLAR SCORE|CONFIDENCE|FINAL SCORE/i)[0];
  const scores = {};
  for (const id of optionIds) {
    const m = line.match(new RegExp(`\\b${id}\\b\\s*[:=]?\\s*(\\d+(?:\\.\\d+)?)`));
    if (m) scores[id] = Math.max(0, Math.min(10, Number(m[1])));
  }
  return scores;
}

export function parseCard(text, optionIds) {
  const stance = field(text, "STANCE");
  const ruin = (field(text, "RUIN RISK").match(/none|possible|likely/i) || [""])[0].toLowerCase();
  const disagree = field(text, "I DISAGREE MOST WITH");
  const target = seatIn(disagree.slice(0, 40));
  const vote = parseVote(field(text, "VOTE"));
  return {
    stance,
    call: field(text, "THE CALL"),
    optionScores: parseOptionScores(text, optionIds),
    pillar: num(field(text, "PILLAR SCORE")) ?? num(field(text, "FINAL PILLAR SCORE")),
    finalScore: num(field(text, "FINAL SCORE")),
    confidence: num(field(text, "CONFIDENCE")),
    ruin,
    door: (field(text, "DOOR").match(/one-way|two-way/i) || [""])[0].toLowerCase(),
    disagreeWith: target ? target.key : null,
    disagreeLine: disagree,
    concede: field(text, "I CONCEDE"),
    moved: field(text, "MOVED"),
    vote,
    amendment: field(text, "AMENDMENT OR DISSENT"),
    oneLine: field(text, "ONE LINE FOR THE FOUNDER"),
    question: field(text, "QUESTION FOR THE FOUNDER"),
    risk: field(text, "THE RISK I SEE"),
    thisWeek: field(text, "WHAT I'D DO THIS WEEK"),
  };
}

/** Return missing or out-of-range fields before a generated card can affect scoring. */
export function validateCard(text, round, optionIds) {
  const issues = [];
  const requireText = (label) => {
    const value = field(text, label);
    if (!value || value === "...") issues.push(`missing ${label}`);
    return value;
  };
  const requireSection = (label) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    const header = new RegExp(`^\\s*\\**${escaped}\\**\\s*:\\s*(.*?)\\s*$`, "i");
    const lines = text.split(/\r?\n/);
    const index = lines.findIndex((line) => header.test(line));
    const inline = index >= 0 ? field(lines[index], label) : "";
    if (inline && inline !== "...") return;
    for (let i = index + 1; index >= 0 && i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      if (/^\**(?:SEAT|I DISAGREE MOST WITH|I CONCEDE|STANCE|OPTION SCORES|PILLAR SCORE|CONFIDENCE|RUIN RISK|MOVED|MY CONDITIONS FOR YES)\**\s*:\s*/i.test(line) || line === "...") break;
      return;
    }
    issues.push(`missing ${label}`);
  };
  const numberField = (label) => {
    const value = field(text, label);
    const match = value.match(/^\s*(-?\d+(?:\.\d+)?)(?:\s*\/\s*-?\d+(?:\.\d+)?)?(?:\s|$)/);
    return match ? Number(match[1]) : null;
  };
  const checkRange = (label, value, min = 0, max = 10) => {
    if (value === null || !Number.isFinite(value) || value < min || value > max) {
      issues.push(`${label} must be a number from ${min} to ${max}`);
    }
  };

  if (![1, 2, 3].includes(round)) return [`unsupported round ${round}`];
  const scoreLine = text.match(/^\s*OPTION SCORES\**[ \t]*:[ \t]*([^\n]+)/im)?.[1] || "";
  for (const id of optionIds) {
    const match = scoreLine.match(new RegExp(`\\b${id}\\b\\s*[:=]?\\s*(-?\\d+(?:\\.\\d+)?)`));
    if (!match) issues.push(`missing score for option ${id}`);
    else checkRange(`option ${id} score`, Number(match[1]));
  }

  if (round === 1 || round === 2) {
    requireText("STANCE");
    checkRange("PILLAR SCORE", numberField("PILLAR SCORE"));
    checkRange("CONFIDENCE", numberField("CONFIDENCE"), 1, 5);
    if (!/^(none|possible|likely)\b/i.test(field(text, "RUIN RISK"))) issues.push("RUIN RISK must be none, possible, or likely");
    if (round === 1) {
      requireText("THE CALL");
      requireText("THE RISK I SEE");
      requireText("WHAT WOULD CHANGE MY MIND");
      requireText("WHAT I'D DO THIS WEEK");
      requireText("QUESTION FOR THE FOUNDER");
      if (!/^(one-way|two-way)\b/i.test(field(text, "DOOR"))) issues.push("DOOR must be one-way or two-way");
    } else {
      requireText("I DISAGREE MOST WITH");
      requireText("I CONCEDE");
      requireSection("ON THE CRUXES");
      if (!/^(no|yes)\b/i.test(field(text, "MOVED"))) issues.push("MOVED must begin with yes or no");
    }
  } else {
    const vote = field(text, "VOTE");
    if (!parseVote(vote)) issues.push("VOTE must be Endorse, Endorse with amendment, or Dissent");
    checkRange("FINAL SCORE", numberField("FINAL SCORE"));
    checkRange("FINAL PILLAR SCORE", numberField("FINAL PILLAR SCORE"));
    requireText("ONE LINE FOR THE FOUNDER");
  }

  return issues;
}
loadRoster();
