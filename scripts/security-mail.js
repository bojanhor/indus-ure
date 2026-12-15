#!/usr/bin/env node
"use strict";

// Runs as the unprivileged Ure notifier, never inside a candidate checkout.
const { createRequire } = require("node:module");
const OWNER = "bojan@indus.si";
const REPO = "https://github.com/bojanhor/indus-ure";
const COUNTS = ["critical", "high", "moderate", "low"];
const ALLOWED = new Set(["kind", "pr", "sha", "initial", ...COUNTS]);
const SUBJECT = {
  approve: "Potrdi varnostno posodobitev",
  alert: "Varnostno opozorilo",
  failed: "Napaka pri varnostnih posodobitvah",
  rollback: "Povrnitev prejšnje različice"
};

function formatNotice(event) {
  if (!event || typeof event !== "object" || Array.isArray(event) ||
      Object.keys(event).some(key => !ALLOWED.has(key)) ||
      typeof event.kind !== "string" || !Object.hasOwn(SUBJECT, event.kind) ||
      typeof event.initial !== "boolean" ||
      COUNTS.some(key => !Number.isSafeInteger(event[key]) || event[key] < 0) ||
      ((event.kind === "approve" || Object.hasOwn(event, "pr")) &&
        (!Number.isSafeInteger(event.pr) || event.pr < 1)) ||
      ((event.kind === "approve" || Object.hasOwn(event, "sha")) &&
        (typeof event.sha !== "string" || !/^[0-9a-f]{40}$/i.test(event.sha)))) {
    throw new Error("Neveljavno varnostno obvestilo.");
  }
  const lines = [
    "INDUS Ure",
    `Varnostna opozorila: kritična ${event.critical}, visoka ${event.high}, zmerna ${event.moderate}, nizka ${event.low}.`,
    ""
  ];
  if (event.kind === "approve") {
    if (event.initial) {
      lines.push(
        "Prva posodobitev vključuje prehod na Archiver 8 za ZIP in Excel (XLSX), varnostne popravke za minimatch, qs in unzipper ter posodobitev omrežne knjižnice Googlovega odjemalca.",
        "Predlagana izdaja je prestala teste in pregled npm brez opozoril. Zgoraj so navedena opozorila trenutno objavljene izdaje.",
        "S potrditvijo dovoliš enkratno objavo te izdaje po uspešni varnostni kopiji tudi zunaj rednega termina."
      );
    } else {
      lines.push("Predlog ne izpolnjuje pogojev za samodejni popravek. Pred odobritvijo preglej spremembe in rezultate testov.");
    }
    lines.push(
      "",
      "Prijavi se v GitHub kot lastnik repozitorija bojanhor in odpri predlog:",
      `${REPO}/pull/${event.pr}`,
      "",
      "Primerjaj celotni SHA zadnje spremembe predloga s tem SHA:",
      event.sha,
      "Če se ne ujemata, predloga ne potrdi.",
      "Če se ujemata in spremembe odobriš, izberi »Create a merge commit«, nato »Merge pull request« in »Confirm merge«. Ne uporabi »Squash« ali »Rebase«.",
      "Odpiranje povezave ali odgovor na to sporočilo ne pomeni odobritve."
    );
  } else {
    if (event.kind === "alert") lines.push("Preveri varnostna opozorila za INDUS Ure in prednostno obravnavaj kritične težave.");
    if (event.kind === "failed") lines.push("Postopek varnostnega posodabljanja ni uspel. Preveri zadnji zagon in stanje aplikacije.");
    if (event.kind === "rollback") lines.push("Pri objavi je bila potrebna povrnitev prejšnje različice. Preveri delovanje aplikacije in vzrok napake.");
    lines.push(`${REPO}/security`);
    if (event.pr) lines.push(`${REPO}/pull/${event.pr}`);
    if (event.sha) lines.push(`SHA: ${event.sha}`);
  }
  return { subject: `INDUS Ure: ${SUBJECT[event.kind]}`, text: lines.join("\r\n") };
}

function rawMessage({ subject, text }) {
  const message = [
    "From: " + OWNER, "To: " + OWNER,
    `Subject: =?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`,
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64", "",
    Buffer.from(text).toString("base64").match(/.{1,76}/g).join("\r\n"), ""
  ];
  return Buffer.from(message.join("\r\n")).toString("base64url");
}

async function ownerTokens(connectionString, Client) {
  const uri = new URL(connectionString);
  if (!["postgresql:", "postgres:"].includes(uri.protocol)) throw new Error("Neveljavna baza.");
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(uri.hostname);
  const client = new Client({
    connectionString, connectionTimeoutMillis: 10000, query_timeout: 10000,
    ssl: local ? false : { rejectUnauthorized: true }
  });
  try {
    await client.connect();
    // The scalar subquery fails closed if multiple users have the owner address.
    const result = await client.query(
      "SELECT (SELECT data->'google'->'tokens' FROM public.indus_users WHERE lower(data->>'email') = $1) AS tokens",
      [OWNER]
    );
    const tokens = result.rows[0]?.tokens;
    if (!tokens?.refresh_token && !tokens?.access_token) throw new Error("Ni povezave Google.");
    return tokens;
  } finally {
    await client.end();
  }
}

async function sendNotice(event, env, { Client, google }) {
  const raw = rawMessage(formatNotice(event));
  if (env.GOOGLE_DRIVE_OWNER_EMAIL !== OWNER || !env.DATABASE_URL ||
      !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REDIRECT_URI) {
    throw new Error("Neveljavna nastavitev obvestil.");
  }
  const tokens = await ownerTokens(env.DATABASE_URL, Client);
  const auth = new google.auth.OAuth2(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, env.GOOGLE_REDIRECT_URI);
  auth.setCredentials(tokens);
  const drive = google.drive({ version: "v3", auth });
  const identity = await drive.about.get({ fields: "user(emailAddress)" }, { timeout: 20000 });
  if (identity.data?.user?.emailAddress !== OWNER) throw new Error("Napačen račun Google.");

  const gmail = google.gmail({ version: "v1", auth });
  const response = await gmail.users.messages.send(
    { userId: "me", requestBody: { raw }, fields: "id" },
    { timeout: 20000, retry: false }
  );
  if (typeof response.data?.id !== "string" || !response.data.id.trim()) throw new Error("Pošiljanje ni potrjeno.");
}

async function main() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error("Predolgo obvestilo.");
    chunks.push(chunk);
  }
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const fromRelease = createRequire("/opt/indus-ure/current/package.json");
  await sendNotice(event, process.env, {
    Client: fromRelease("pg").Client, google: fromRelease("googleapis").google
  });
}

if (require.main === module) {
  // Never send credential-bearing DB/Google exceptions to the system journal.
  const fail = () => {
    process.stderr.write("INDUS Ure: pošiljanje varnostnega obvestila ni potrjeno.\n");
    process.exitCode = 1;
  };
  process.once("uncaughtException", fail);
  main().catch(fail);
}

module.exports = { formatNotice, sendNotice };
