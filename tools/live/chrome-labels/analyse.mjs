#!/usr/bin/env node
// What the results of the label test say (see run.mjs). The four questions:
// did the script get every reply, were X's labels found in them, were they
// known before the pictures were drawn, and did X keep working?
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const round = value => Math.round(value * 10) / 10;
const spread = values => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? { n: sorted.length, min: round(sorted[0]), median: round(sorted[sorted.length >> 1]), max: round(sorted.at(-1)) } : { n: 0 };
};
const add = (table, key, amount = 1) => { table[key] = (table[key] || 0) + amount; };

export function analyse(raw) {
  const entries = [...new Map(raw.map(entry => [entry.id, entry])).values()];
  const of = kind => entries.filter(entry => entry.kind === kind);
  const installed = of('installed').at(-1), finish = of('finish').at(-1);

  // Documents that had the test's script in them.
  const documents = new Map(of('document').map(entry => [entry.document, entry]));
  const leftAt = new Map(of('left').map(entry => [entry.document, entry.at]));

  // === 1. Every reply Chrome received, and what became of it ===
  const requests = new Map();
  for (const entry of of('net')) {
    const key = [entry.request, entry.document, entry.operation].join('|'); // Chrome counts from 1 again after a restart
    const request = requests.get(key) || {};
    if (entry.stage === 'begin') Object.assign(request, entry, { startedAt: entry.at });
    else Object.assign(request, { ...entry, operation: request.operation ?? entry.operation, endedAt: entry.at, outcome: entry.stage, url: request.url ?? entry.url, document: request.document ?? entry.document });
    requests.set(key, request);
  }
  const calls = new Map();
  const callKey = entry => entry.document + '|' + entry.n;
  for (const call of of('call')) calls.set(callKey(call), { ...call });
  for (const reply of of('reply')) Object.assign(calls.get(callKey(reply)) || {}, { reply });
  for (const unread of of('unread')) Object.assign(calls.get(callKey(unread)) || {}, { unread });
  const waiting = new Map();
  for (const call of calls.values()) {
    const key = [call.document, call.method, call.url].join('|');
    waiting.set(key, [...(waiting.get(key) || []), call]);
  }
  for (const list of waiting.values()) list.sort((a, b) => a.requestAt - b.requestAt);
  const replies = { received: 0, read: 0, byOperation: {}, notRead: [], failed: [], unfinished: 0 };
  for (const request of [...requests.values()].sort((a, b) => a.startedAt - b.startedAt)) {
    const call = waiting.get([request.document, request.method, request.url].join('|'))?.shift();
    const name = request.operation;
    if (request.outcome !== 'done') {
      if (!request.outcome) replies.unfinished += 1;
      else replies.failed.push({ operation: name, error: request.error, script: call?.unread?.error ?? (call?.reply ? 'read' : 'nothing') });
      continue;
    }
    replies.received += 1;
    const row = replies.byOperation[name] ||= { received: 0, read: 0, posts: 0, mediaPosts: 0, markedPosts: 0, labelledPosts: 0, flaggedAccounts: 0, statuses: {}, types: {} };
    row.received += 1;
    add(row.statuses, request.status);
    if (call?.reply) {
      replies.read += 1;
      row.read += 1;
      for (const field of ['posts', 'mediaPosts', 'markedPosts', 'labelledPosts', 'flaggedAccounts']) row[field] += call.reply[field] || 0;
      add(row.types, String(call.reply.type).split(';')[0]);
      if (!call.reply.payloads) replies.unreadable = (replies.unreadable || 0) + 1;
      continue;
    }
    const reason = call?.unread ? 'the script could not read it: ' + call.unread.error
      : call ? (leftAt.has(request.document) ? 'the page was left before it was read' : 'the script never got it')
        : !request.document || request.tab < 0 ? 'made outside any page (worker)'
          : !documents.get(request.document)?.hook ? 'made by a page without the test’s script'
            : 'made around the script (worker or frame of the page)';
    replies.notRead.push({ operation: name, status: request.status, reason, type: request.type, tab: request.tab, openBefore: !!installed?.openBefore?.includes(request.tab) });
  }
  // Calls the script saw that Chrome's counter did not: then the counter itself would be unreliable.
  replies.notCounted = [...waiting.values()].flat().filter(call => call.reply).map(call => call.operation);

  // === 2. X's labels ===
  const labels = { fields: {}, notSensitive: 0, missed: [], otherFields: {} };
  for (const entry of of('warnings')) {
    for (const [name, count] of Object.entries(entry.fields)) {
      const row = labels.fields[name] ||= { found: 0, understood: 0, missed: 0, where: {} };
      for (const key of ['found', 'understood', 'missed']) row[key] += count[key];
      add(row.where, entry.operation || 'page itself', count.found);
    }
    labels.notSensitive += entry.notSensitive;
    labels.missed.push(...entry.missed.map(item => ({ ...item, operation: entry.operation })));
    Object.assign(labels.otherFields, entry.otherFields);
  }

  // === 3. Pictures ===
  const shown = new Map(); // the last note on each picture of each page
  for (const entry of of('picture')) shown.set(entry.document + '|' + entry.picture, entry);
  const pictures = { seen: shown.size, drawn: 0, withData: 0, withoutData: {}, dataBeforeDrawing: 0, labelled: {}, covers: {}, dataLead: [], late: [] };
  for (const picture of shown.values()) {
    add(pictures.covers, picture.cover ? picture.cover + (picture.shown ? ', shown before' : '') : 'visible');
    if (picture.dataAt) pictures.withData += 1;
    else add(pictures.withoutData, picture.page + ' · ' + picture.type + (picture.postKnown ? ' · its post is known' : '') + (picture.drawnAt ? '' : ' · not drawn'));
    if (picture.drawnAt) {
      pictures.drawn += 1;
      if (picture.dataAt) {
        pictures.dataLead.push(picture.drawnAt - picture.dataAt);
        if (picture.dataAt <= picture.drawnAt) pictures.dataBeforeDrawing += 1;
      }
    }
    if (picture.label) {
      const row = pictures.labelled[picture.label] ||= { pictures: 0, beforeItEnteredThePage: 0, beforeItWasDrawn: 0, afterItWasDrawn: 0, notDrawn: 0, lead: [] };
      row.pictures += 1;
      if (picture.labelAt <= picture.insertedAt) row.beforeItEnteredThePage += 1;
      if (!picture.drawnAt) row.notDrawn += 1;
      else {
        row.lead.push(picture.drawnAt - picture.labelAt);
        if (picture.labelAt <= picture.drawnAt) row.beforeItWasDrawn += 1;
        else { row.afterItWasDrawn += 1; pictures.late.push({ label: picture.label, page: picture.page, late: round(picture.labelAt - picture.drawnAt) }); }
      }
    }
  }
  pictures.dataLead = spread(pictures.dataLead);
  for (const row of Object.values(pictures.labelled)) row.lead = spread(row.lead);

  // === 4. X itself ===
  const read = [...calls.values()].map(call => call.reply).filter(Boolean);
  const faults = {};
  for (const fault of of('fault')) add(faults, (fault.ours ? '[stack names the test] ' : '') + fault.text);
  const health = {
    answer: finish ? (finish.worked ? 'worked as usual' : 'something was different') : 'not answered', remark: finish?.remark || '',
    heldBack: spread(read.map(reply => reply.releasedAt - reply.textAt)), reading: spread(read.map(reply => reply.readMs)),
    sinceAnswerBegan: spread(read.map(reply => reply.releasedAt - reply.headersAt)), size: spread(read.map(reply => reply.length)),
    faults, ownFaults: of('own fault').map(entry => entry.text),
  };

  const embedded = of('embedded');
  const pages = {};
  for (const view of of('view')) add(pages, view.page);
  const times = entries.map(entry => entry.at).filter(Number.isFinite);
  // The last word on each page about the mark on <html>.
  const marks = [...new Map([...of('loaded'), ...of('left')].filter(entry => documents.get(entry.document)?.hook).map(entry => [entry.document, entry])).values()];
  return {
    browser: installed?.browser, minutes: times.length ? round((Math.max(...times) - Math.min(...times)) / 60000) : 0,
    signedIn: of('loaded').map(entry => entry.signedIn), pages, careful: of('careful').map(entry => entry.page + (entry.on ? ' on' : ' off')),
    documents: { withScript: [...documents.values()].filter(entry => entry.hook).length, without: [...documents.values()].filter(entry => !entry.hook).length, scriptsBefore: [...documents.values()].map(entry => entry.scriptsBefore) },
    marks: { pages: marks.length, clearedOn: new Set(of('mark cleared').map(entry => entry.document)).size, after: spread(of('mark cleared').map(entry => entry.after)), gone: marks.filter(entry => !entry.marked).length, otherRoot: marks.filter(entry => !entry.sameRoot).length },
    embedded: { scripts: embedded.length, payloads: embedded.reduce((sum, entry) => sum + entry.payloads, 0), posts: embedded.reduce((sum, entry) => sum + entry.posts, 0), labelledPosts: embedded.reduce((sum, entry) => sum + entry.labelledPosts, 0), flaggedAccounts: embedded.reduce((sum, entry) => sum + entry.flaggedAccounts, 0) },
    replies, labels, pictures, health,
  };
}

export const readEntries = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const result = analyse(readEntries(process.argv[2] || path.join(root, 'artifacts', 'chrome-labels', 'results.jsonl')));
  console.dir(result, { depth: 8, maxArrayLength: 60, breakLength: 180 });
}
