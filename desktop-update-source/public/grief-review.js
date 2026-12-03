'use strict';

const reviewStatuses = ['Unreviewed', 'Confirmed', 'Dismissed', 'Needs another look'];

function reviewKey(type, time, attacker, targets, kind = '') {
  const ids = targets.map(p => p.id).sort();
  return 'grief-review:' + JSON.stringify([model.__code.toLowerCase(), type, time, attacker.id, ids, kind]);
}
function wkReviewKey(w) {
  return reviewKey('wkey', w.e.t, w.A, [w.B], w.e.downed ? 'knock' : 'elim');
}
function burstReviewKey(report, burst) {
  return reviewKey('offspawn', burst.t, report.C, [...burst.targets]);
}
function reviewStatus(key) {
  try {
    const saved = localStorage.getItem(key);
    return reviewStatuses.includes(saved) ? saved : 'Unreviewed';
  } catch { return 'Unreviewed'; }
}
function showReview(key) {
  return !$('gr-unreviewed').checked || reviewStatus(key) === 'Unreviewed';
}

function ruleContext(t, attacker, targets) {
  const storm = stormAt(t);
  const surge = storm ? stormSurgeAt(t) : null;
  const zone = storm ? 'Zone ' + storm.phaseNo + (storm.shrinking ? ' closing' : '') : 'Zone unknown';
  const surgeText = storm && model.roster.some(p => p.track?.length)
    ? (surge?.state || 'inactive') + ' (estimated)' : 'unknown';
  function side(players) {
    return new Set(players.flatMap(p => !model.isSolo && p.team != null && p.team >= 0
      ? (model.teams.get(p.team) || [p]).map(x => x.id) : [p.id]));
  }
  const source = side([attacker]), target = side(targets);
  function credited(from, to) {
    if (!model.hasShots) return 'unknown';
    let total = 0;
    for (const id of from) {
      for (const hit of damageLedger().dealt.get(id) || []) {
        if (hit.t < t && to.has(hit.victim.id)) total += hit.dmg;
      }
    }
    return total > 0 ? '≈' + Math.round(total) : 'unknown';
  }
  return [zone + ' · Surge ' + surgeText,
    'Prior damage (estimated) · Attacking side → target side: ' + credited(source, target)
      + ' · Reverse: ' + credited(target, source),
    'Totals include attributed damage earlier in this replay. Unknown means no attributable damage was found.'];
}

function pushEvidence(t, attacker, target) {
  const members = p => p.team == null || p.team < 0 || model.isSolo ? [p] : model.teams.get(p.team) || [p];
  const defending = members(target);
  const alive = defending.filter(p => isAlive(p, t));
  const output = [alive.length === 1 ? 'Possible solo target: one opponent recorded alive. Keying solos is prohibited.' :
    'Target side recorded alive: ' + alive.length + '. Verify the roster at the start of the push.'];
  const attackers = new Set(members(attacker).map(p => p.id));
  const defenderIds = new Set(defending.map(p => p.id));
  const knocks = (model.events || []).filter(e => e.t <= t && e.downed && !e.revived && attackers.has(e.killer) && defenderIds.has(e.victim));
  const knock = knocks.at(-1);
  if (knock) {
    const pos = posAt(model.byId.get(knock.victim), knock.t);
    const later = model.events.some(e => e.victim === knock.victim && e.t > knock.t && e.t <= t && (e.revived || !e.downed));
    const state = !Number.isFinite(pos?.flags) ? 'airborne status unknown' :
      pos.flags & AIRBORNE ? 'airborne knock — cannot authorize a push' : 'target recorded grounded';
    output.push('Latest prior team knock: ' + fmtGriefTime(gameClock(knock.t)) + ' · ' + state +
      (later ? ' · subsequent revive or elimination recorded.' : ' · verify knock was still in effect.'));
  } else output.push('No prior knock by the pushing team on this team found in the replay.');
  output.push('Surge exception: verify the pushing team was at risk of dying after the warning began. The warning alone does not establish risk.');
  return output;
}

function addReviewTools(container, key, eventTime, contextTime, attacker, targets, moment) {
  const wrap = document.createElement('div');
  wrap.className = 'gr-review';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = 'Copy for Staff';
  const seconds = Math.max(0, Math.round(gameClock(eventTime)) - 10);
  const line = seconds + 'S ' + attacker.name + ' -> ' + targets.map(p => p.name).join(' / ');
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(line);
      showToast('Copied: ' + line);
    } catch {
      let field = wrap.querySelector('input');
      if (!field) {
        field = document.createElement('input');
        field.readOnly = true;
        field.setAttribute('aria-label', 'Staff entry to copy');
        wrap.append(field);
      }
      field.value = line;
      field.focus();
      field.select();
      showToast('Press Ctrl+C to copy the selected staff entry.');
    }
  };
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Review decision for ' + line);
  for (const status of reviewStatuses) select.add(new Option(status, status));
  select.value = reviewStatus(key);
  select.onchange = () => {
    try {
      if (select.value === 'Unreviewed') localStorage.removeItem(key);
      else localStorage.setItem(key, select.value);
    } catch {
      select.value = reviewStatus(key);
      showToast('Could not save the review decision on this device.');
      return;
    }
    if ($('gr-unreviewed').checked) renderGrief();
  };
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Rule context · ' + moment + ' ' + fmtGriefTime(gameClock(contextTime));
  details.append(summary);
  details.ontoggle = () => {
    if (!details.open || details.childElementCount > 1) return;
    const evidence = ruleContext(contextTime, attacker, targets);
    if (moment !== 'burst') evidence.push(...pushEvidence(contextTime, attacker, targets[0]));
    for (const line of evidence) {
      const p = document.createElement('p');
      p.textContent = line;
      details.append(p);
    }
  };
  wrap.append(copy, select, details);
  container.append(wrap);
}
