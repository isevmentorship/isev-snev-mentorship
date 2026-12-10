/* ============================================================
   ISEV-SNEV Mentorship Program -- Sheets matching engine
   Implements ARCHITECTURE.md §6 (matching), §7 (no-match handling),
   plus a weekly Drive snapshot backup of the whole spreadsheet.

   INSTALL (one time, ~3 minutes)
   1. Open the applications Google Sheet -> Extensions -> Apps Script.
      This is the same project that holds the form handler (doPost).
   2. Click + next to Files -> Script. Name it "matching_engine".
      Paste this entire file. Save.
   3. In the toolbar function dropdown pick `setupMentorshipSystem`
      and click Run. Authorize when prompted. This:
        - adds a `status` column to the Applications sheet (if missing)
        - creates the `Settings`, `Proposed Matches`, and `Never Match` tabs
        - installs the nightly matching trigger (~2am) and the weekly
          snapshot trigger (Mondays ~4am)
   4. Reload the Sheet. A "Mentorship" menu appears with manual actions.

   DAILY USE (one-to-one flow)
   - New applications arrive with a blank status (= "submitted").
   - The committee reviews each row and sets status to `accepted`
     (or `declined` / `withdrawn` / `ineligible`). Only accepted
     applicants are matched.
   - `ineligible` is the final-pass status for applicants without a full
     ISEV membership (Junior or Senior) in good standing. Setting it does
     two things on the NEXT pipeline run: the person is excluded from
     matching, and they get a one-time explanatory email (stamped in
     `ineligible_emailed_at`) inviting them to reapply in a future cycle
     once they are a member in good standing. Nothing is sent until an
     admin sets the status by hand.
   - The engine cross-optimizes the whole pool each run: every mentee gets
     at most ONE mentor, every mentor takes at most min(mentor_slots, 2)
     mentees, and the assignment maximizes total fit across all pairs
     (exact-score ties go to the earlier applicant). Pairs land in
     `Proposed Matches` as `proposed` - one unique row per mentee.
   - Unmatched mentees get ONE `held-below-threshold` row (their best
     remaining option, also slot-respecting) with `below_by_pts` showing
     how many points short of the threshold it is.
   - Everyone accepted but left without a fresh pair also gets an
     `unmatched` row with the reason, so the tab reports the whole pool.
   - While `auto_send_compacts` is FALSE (review period), the committee
     sets each pair to `admin-approved` by hand; compacts then go out
     automatically. Set it TRUE and fresh pairs are approved + compacted
     the same night with no committee click.
   - Signing the compact IS accepting the match: when both sign, the pair
     activates and both get the introduction email. Compacts unsigned for
     compact_expiry_days expire: signers return to the pool, non-signers
     park as `unresponsive`.
   - Mentor capacity: a mentor stays in the pool until their count of
     matches in status {admin-approved, compact-sent, compact-signed,
     active} reaches their `mentor_slots` (capped program-wide at 2).
   ============================================================ */

const APPLICATIONS_SHEET_INDEX = 0; // applications must stay the first tab
const MATCHES_SHEET = 'Proposed Matches';
const SETTINGS_SHEET = 'Settings';
const NEVER_MATCH_SHEET = 'Never Match';
const COMPACTS_SHEET = 'Compacts';
const SURVEYS_SHEET = 'Surveys';
// Drive folder holding 'Mentor Toolkit.pdf' and 'Mentee Toolkit.pdf' to
// attach to onboarding emails. If the folder/file is missing, the email
// still goes out and says the toolkit will follow separately.
const TOOLKIT_FOLDER = 'Mentorship Toolkits';
const BACKUP_FOLDER = 'ISEV-SNEV Mentorship Backups';
const BACKUPS_TO_KEEP = 26;
const DIGEST_EMAIL = 'isevmentorship@gmail.com';
// Named MENTORSHIP_* to avoid colliding with the form handler's consts
// (duplicate top-level consts across files crash the whole project).
const MENTORSHIP_SITE_URL = 'https://isevmentorship.github.io/isev-snev-mentorship/';
const MENTORSHIP_PROGRAM = 'ISEV-SNEV Mentorship Program';

// Topic id -> human label (must match apply.js / ARCHITECTURE §3.1).
const TOPIC_LABELS = {
  career_transition: 'Career transitions',
  industry_advancement: 'Industry career advancement',
  academic_career: 'Academic career development',
  grant_writing: 'Grant and fellowship writing',
  networking: 'Networking in the EV community',
  job_search: 'Job search and interviewing',
  communication: 'Scientific communication and presentation',
  leadership: 'Leadership and management',
  long_term_trajectory: 'Long-term career trajectory',
  work_life: 'Work-life balance and sustainability',
  dei: 'Diversity, equity and inclusion',
  publishing: 'Publishing strategy',
  mentoring_others: 'Mentoring others',
  international_moves: 'International moves and relocation'
};

// §6.2 rank weight table (rank 1..5)
const RANK_WEIGHTS = [0.35, 0.25, 0.20, 0.12, 0.08];

// Match statuses the committee owns; regeneration never deletes these.
const PRESERVED_MATCH_STATUSES = [
  'admin-approved', 'compact-sent', 'compact-signed',
  'active', 'completed', 'terminated-early', 'declined'
];

// Dropdown-chip option lists, applied as data validation by setup.
const APPLICANT_STATUS_OPTIONS = [
  'submitted', 'accepted', 'unresponsive',
  'matched-pending', 'matched', 'graduated', 'declined', 'withdrawn',
  'ineligible'
];
const MATCH_STATUS_OPTIONS = [
  'proposed', 'admin-approved', 'compact-sent',
  'compact-signed', 'active', 'completed', 'terminated-early',
  'declined', 'expired', 'held-below-threshold', 'unmatched'
];

// Column layouts of the token-tracked tabs.
const COMPACT_HEADERS = [
  'token', 'pair_key', 'role', 'email', 'name', 'counterpart_email',
  'sent_at', 'viewed_at', 'signed_at', 'signed_name', 'reminders'
];
const SURVEY_HEADERS = [
  'token', 'pair_key', 'wave', 'role', 'email', 'name',
  'sent_at', 'viewed_at', 'responded_at', 'reminders', 'answers_json'
];
// Statuses that consume a mentor slot (§3.4 mentor capacity rule).
const SLOT_CONSUMING_STATUSES = [
  'admin-approved', 'compact-sent', 'compact-signed', 'active'
];

// UTC offsets for the form's timezone dropdown (standard time; the 5-hour
// window makes DST drift immaterial).
const TZ_OFFSETS = {
  'America/Los_Angeles': -8, 'America/Denver': -7, 'America/Chicago': -6,
  'America/New_York': -5, 'America/Mexico_City': -6, 'America/Bogota': -5,
  'America/Sao_Paulo': -3, 'America/Buenos_Aires': -3,
  'Europe/London': 0, 'Europe/Paris': 1, 'Europe/Helsinki': 2,
  'Africa/Johannesburg': 2, 'Asia/Dubai': 4, 'Asia/Tehran': 3.5,
  'Asia/Kolkata': 5.5, 'Asia/Singapore': 8, 'Asia/Tokyo': 9,
  'Australia/Sydney': 10, 'Pacific/Auckland': 12
};

// §4.7 defaults; the Settings tab overrides these.
const DEFAULT_SETTINGS = [
  ['weight_topic_overlap', 0.70, 'Score weight for topic overlap (§6.4)'],
  ['weight_focus_overlap', 0.30, 'Score weight for focus-area overlap (§6.4)'],
  ['secondary_topic_weight', 0.30, 'Multiplier on mentee secondary-tier overlap (§6.2)'],
  ['locality_window_hours', 5, 'Max UTC-offset difference (§6.1); mentee time-zone flexibility can widen it'],
  ['allow_same_institution', 'FALSE', 'TRUE bypasses the same-institution filter (§6.7)'],
  ['consumer_email_domains', 'gmail.com, outlook.com, hotmail.com, yahoo.com, icloud.com, proton.me, protonmail.com', 'Domains ignored by the shared-domain heuristic'],
  ['match_threshold_percent', 50, 'Below this, pair is written as held-below-threshold (§7)'],
  ['seniority_buffer_pct', 20, 'Unused since cross-optimized matching (kept so old installs keep their row): exact-score ties now go to the earlier applicant automatically'],
  ['auto_send_compacts', 'FALSE', 'FALSE = committee reviews each proposed pair and sets admin-approved by hand (review period). TRUE = proposed pairs are auto-approved and compacts go out the same night'],
  ['compact_expiry_days', 14, 'Unsigned compacts expire after this many days: non-signers park as unresponsive, signers return to the pool'],
  ['meeting_check_after_days', 14, 'Days after the introduction to send the one-click were-you-able-to-meet check'],
  ['reminder_after_days', 7, 'One reminder email after this many days without a response (compacts, surveys)'],
  ['stalled_after_days', 14, 'Digest flags a person as unresponsive after this many days'],
  ['pool_wait_flag_days', 14, 'Digest flags accepted applicants who have waited in the pool this long with no match proposed'],
  ['checkin_after_days', 180, '6-month check-in survey goes out this many days after match_start'],
  ['closeout_after_days', 365, '12-month closeout survey goes out this many days after match_start']
];

/* ---------------- Setup, menu, triggers ---------------- */

function setupMentorshipSystem() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  // 1. status + matched_with + pool_entered_at columns on Applications
  const apps = ss.getSheets()[APPLICATIONS_SHEET_INDEX];
  ['status', 'matched_with', 'pool_entered_at', 'flags', 'ineligible_emailed_at'].forEach(function (col) {
    const headers = apps.getRange(1, 1, 1, apps.getLastColumn()).getValues()[0];
    if (headers.indexOf(col) === -1) {
      apps.getRange(1, apps.getLastColumn() + 1).setValue(col);
    }
  });

  // 2. Settings tab - created if missing, and any NEW keys are appended on
  //    every run (existing rows and their values are never touched, so
  //    committee-tuned numbers survive upgrades).
  let settings = ss.getSheetByName(SETTINGS_SHEET);
  if (!settings) {
    settings = ss.insertSheet(SETTINGS_SHEET);
    settings.getRange(1, 1, 1, 3).setValues([['key', 'value', 'notes']])
      .setFontWeight('bold');
    settings.setColumnWidths(1, 3, 240);
  }
  const existingKeys = {};
  if (settings.getLastRow() > 1) {
    settings.getRange(2, 1, settings.getLastRow() - 1, 1).getValues()
      .forEach(function (r) { if (r[0]) existingKeys[String(r[0]).trim()] = true; });
  }
  DEFAULT_SETTINGS.forEach(function (row) {
    if (!existingKeys[row[0]]) settings.appendRow(row);
  });

  // 3. Proposed Matches tab (header row is re-written so upgrades that add
  //    columns, like match_start, migrate existing installs)
  let matches = ss.getSheetByName(MATCHES_SHEET);
  if (!matches) {
    matches = ss.insertSheet(MATCHES_SHEET);
    matches.setFrozenRows(1);
  }
  matches.getRange(1, 1, 1, MATCH_HEADERS.length)
    .setValues([MATCH_HEADERS]).setFontWeight('bold');

  // 4. Never Match tab (§6.8)
  let never = ss.getSheetByName(NEVER_MATCH_SHEET);
  if (!never) {
    never = ss.insertSheet(NEVER_MATCH_SHEET);
    never.getRange(1, 1, 1, 3)
      .setValues([['email_a', 'email_b', 'reason']]).setFontWeight('bold');
  }

  // 4b. Token-tracked tabs: Profile Links, Compacts, Surveys. Header rows
  //     are re-written on every setup run so column additions migrate.
  [[COMPACTS_SHEET, COMPACT_HEADERS],
   [SURVEYS_SHEET, SURVEY_HEADERS]].forEach(function (spec) {
    let sh = ss.getSheetByName(spec[0]);
    if (!sh) { sh = ss.insertSheet(spec[0]); sh.setFrozenRows(1); }
    sh.getRange(1, 1, 1, spec[1].length).setValues([spec[1]]).setFontWeight('bold');
  });

  // 4c. Dropdown chips on the status-like columns the committee edits.
  const appHeaders = apps.getRange(1, 1, 1, apps.getLastColumn()).getValues()[0].map(String);
  const appStatusCol = appHeaders.indexOf('status');
  if (appStatusCol !== -1) applyDropdown_(apps, appStatusCol + 1, APPLICANT_STATUS_OPTIONS);
  applyDropdown_(matches, mcol_('status') + 1, MATCH_STATUS_OPTIONS);
  // Settings: allow_same_institution gets a TRUE/FALSE chip.
  if (settings.getLastRow() > 1) {
    const keys = settings.getRange(2, 1, settings.getLastRow() - 1, 1).getValues();
    keys.forEach(function (k, i) {
      if (['allow_same_institution', 'auto_send_compacts'].indexOf(String(k[0]).trim()) !== -1) {
        settings.getRange(i + 2, 2).setDataValidation(
          SpreadsheetApp.newDataValidation()
            .requireValueInList(['TRUE', 'FALSE'], true).setAllowInvalid(false).build());
      }
    });
  }

  // 5. Triggers (idempotent: remove ours, re-add)
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['nightlyMatchRun', 'weeklySnapshot'].indexOf(t.getHandlerFunction()) !== -1) {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('nightlyMatchRun').timeBased().everyDays(1).atHour(2).create();
  ScriptApp.newTrigger('weeklySnapshot').timeBased()
    .onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(4).create();

  notify_(
    'Mentorship system ready.\n\n' +
    '- Mark applicants "accepted" in the new status column to admit them to the pool.\n' +
    '- Matching runs nightly at ~2am and writes to "Proposed Matches".\n' +
    '- Backups run Mondays ~4am into the Drive folder "' + BACKUP_FOLDER + '".\n' +
    '- Use the Mentorship menu to run either on demand.');
}

// Show a message without ever blocking: when run from the script editor
// there is no dialog UI to click, and a blocking alert() looks like a hang.
// toast() is non-blocking; Logger covers headless runs (triggers/editor).
function notify_(message) {
  Logger.log(message);
  try {
    SpreadsheetApp.getActiveSpreadsheet().toast(message, 'Mentorship', 10);
  } catch (e) { /* no UI available (e.g. time-driven trigger) - log only */ }
}

// Data-validation dropdown on a whole column (below the header). Renders as
// selectable chips in the Sheets UI; API writes are unaffected. Colors can
// be assigned once in the UI (open the dropdown -> gear icon) and persist.
function applyDropdown_(sheet, colIndex1, options) {
  const rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(options, true)
    .setAllowInvalid(false)
    .setHelpText('Pick one of: ' + options.join(', '))
    .build();
  sheet.getRange(2, colIndex1, sheet.getMaxRows() - 1, 1).setDataValidation(rule);
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Mentorship')
    .addItem('Generate matches now', 'generateMatchesFromMenu')
    .addItem('Run full daily pipeline now (incl. digest)', 'sendDigestFromMenu')
    .addItem('Snapshot backup now', 'weeklySnapshot')
    .addSeparator()
    .addItem('Setup / repair (run once)', 'setupMentorshipSystem')
    .addToUi();
}

function generateMatchesFromMenu() {
  const result = generateMatches();
  notify_(
    'Matching complete. Proposals written: ' + result.written +
    ' (held below threshold: ' + result.held +
    '). Unmatched in pool: ' + result.unmatched +
    '. Pool: ' + result.mentees + ' mentee(s), ' + result.mentors + ' mentor(s).');
}

function sendDigestFromMenu() {
  nightlyMatchRun();
  notify_('Pipeline ran; digest sent to ' + DIGEST_EMAIL + '.');
}

// The daily pipeline, in deliberate order:
//   0. pool bookkeeping (stamp/clear pool_entered_at timers)
//   1. retire matched people from the pool (so step 4 never re-proposes them)
//   2. expire compacts unsigned past compact_expiry_days (signers return to
//      the pool with an email; non-signers parked as 'unresponsive')
//   3. lifecycle: compacts out for admin-approved pairs, activation + intro
//      email when both have signed, reminders, stall detection, surveys
//   4. generate fresh matches: cross-optimized over the whole pool - one
//      unique pair per mentee, mentors capped at min(mentor_slots, 2)
//   5. if auto_send_compacts is TRUE: auto-approve the fresh pairs and send
//      their compacts immediately; otherwise they wait as 'proposed' for
//      the committee to set admin-approved (review period)
//   6. one digest email covering all of it
function nightlyMatchRun() {
  poolBookkeeping_();
  const retired = retireMatchedFromPool_();
  const expiry = resolveExpiredCompacts_();
  const ineligibleSent = sendIneligibilityEmails_();
  const lifecycle = progressLifecycle_();
  const result = generateMatches();
  const auto = maybeAutoApprove_(result);
  sendCommitteeDigest(result, {
    retired: retired, expiry: expiry, lifecycle: lifecycle, auto: auto,
    ineligibleSent: ineligibleSent
  });
}

// Final-pass ineligibility notices. An admin setting an applicant's status
// to 'ineligible' (full ISEV membership - Junior or Senior - could not be
// confirmed) is the trigger: NOTHING is sent until that status is set by
// hand, and the email goes out on the next pipeline run, the same run that
// sends compacts for freshly approved pairs. Send-once: the first send
// stamps ineligible_emailed_at; one email per address even when the person
// has several rows (mentor+mentee, repeat applications) - sibling rows are
// stamped together. A failed send leaves the row unstamped so it retries
// on the next run.
function sendIneligibilityEmails_() {
  const apps = SpreadsheetApp.getActiveSpreadsheet().getSheets()[APPLICATIONS_SHEET_INDEX];
  if (apps.getLastRow() < 2) return [];
  const values = apps.getDataRange().getValues();
  const headers = values[0].map(String);
  const cEmail = headers.indexOf('email'), cStatus = headers.indexOf('status'),
        cName = headers.indexOf('full_name'), cStamp = headers.indexOf('ineligible_emailed_at');
  if (cEmail === -1 || cStatus === -1 || cStamp === -1) return [];

  // Any row already stamped covers every row with the same email.
  const alreadySent = {};
  for (let i = 1; i < values.length; i++) {
    const email = String(values[i][cEmail] || '').trim().toLowerCase();
    if (email && String(values[i][cStamp] || '')) alreadySent[email] = true;
  }

  const sent = [];
  const now = new Date().toISOString();
  for (let i = 1; i < values.length; i++) {
    if (String(values[i][cStatus] || '').trim().toLowerCase() !== 'ineligible') continue;
    const email = String(values[i][cEmail] || '').trim().toLowerCase();
    if (!email || String(values[i][cStamp] || '')) continue;
    if (!alreadySent[email]) {
      const name = properName_(String(values[i][cName] || '')) || 'there';
      try {
        sendMail_(email,
          MENTORSHIP_PROGRAM + ' - your application and ISEV membership',
          'Hi ' + name + ',\n\n' +
          'Thank you for applying to the ' + MENTORSHIP_PROGRAM + ' - we really ' +
          'appreciate your interest.\n\n' +
          'Participation in the program requires a full ISEV membership (Junior ' +
          'or Senior) in good standing. When we checked applications against the ' +
          'ISEV membership records we were unable to confirm one for you, so we ' +
          'cannot include your application in the current cycle. Please note ' +
          'that an SNEV membership on its own, or a lapsed ISEV membership, ' +
          'does not qualify.\n\n' +
          'We would be happy to consider your application in a future cycle: ' +
          'once you hold a full ISEV membership in good standing, simply apply ' +
          'again in the next application window. Eligibility details and program ' +
          'information are here:\n' + MENTORSHIP_SITE_URL + '\n\n' +
          'If you believe this is a mistake - for example you joined or renewed ' +
          'recently - just reply to this email and we will gladly recheck.\n\n' +
          '- The ISEV-SNEV Mentorship Committee');
        alreadySent[email] = true;
        sent.push(email);
      } catch (err) {
        continue;   // no stamp -> retried next run; failure visible in executions log
      }
    }
    apps.getRange(i + 1, cStamp + 1).setValue(now);
  }
  return sent;
}

// Review-period gate: while auto_send_compacts is FALSE, fresh pairs sit as
// 'proposed' until the committee sets them to admin-approved by hand. Flip
// the setting to TRUE once you trust the matcher, and fresh pairs are
// approved and get their compact emails the same night.
function maybeAutoApprove_(result) {
  if (!result.settings.auto_send_compacts) return { approved: [], compactsSent: [] };
  const m = matchRows_();
  const approved = [];
  m.rows.forEach(function (r, i) {
    if (String(r[mcol_('status')]).trim().toLowerCase() !== 'proposed') return;
    m.sheet.getRange(i + 2, mcol_('status') + 1).setValue('admin-approved');
    approved.push(String(r[mcol_('pair_key')]));
  });
  const compactsSent = approved.length ? sendCompactsForApproved_() : [];
  return { approved: approved, compactsSent: compactsSent };
}

/* ---------------- Data access ---------------- */

function getSettings() {
  const out = {};
  DEFAULT_SETTINGS.forEach(function (r) { out[r[0]] = r[1]; });
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SETTINGS_SHEET);
  if (sheet && sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues().forEach(function (r) {
      if (r[0]) out[String(r[0]).trim()] = r[1];
    });
  }
  ['weight_topic_overlap', 'weight_focus_overlap', 'secondary_topic_weight',
   'locality_window_hours', 'match_threshold_percent',
   'seniority_buffer_pct', 'compact_expiry_days', 'meeting_check_after_days',
   'reminder_after_days', 'stalled_after_days',
   'checkin_after_days', 'closeout_after_days',
   'pool_wait_flag_days'
  ].forEach(function (k) { out[k] = Number(out[k]); });
  out.allow_same_institution = String(out.allow_same_institution).toUpperCase() === 'TRUE';
  out.auto_send_compacts = String(out.auto_send_compacts).toUpperCase() === 'TRUE';
  out.consumer_email_domains = String(out.consumer_email_domains)
    .split(',').map(function (d) { return d.trim().toLowerCase(); }).filter(String);
  return out;
}

function readApplicants() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[APPLICATIONS_SHEET_INDEX];
  if (sheet.getLastRow() < 2) return [];
  const values = sheet.getDataRange().getValues();
  const headers = values[0].map(String);
  const idx = function (name) { return headers.indexOf(name); };
  const rows = [];
  for (let r = 1; r < values.length; r++) {
    const get = function (name) {
      const i = idx(name);
      return i === -1 ? '' : String(values[r][i] || '').trim();
    };
    const email = get('email').toLowerCase();
    if (!email) continue;
    rows.push({
      row: r + 1,
      timestamp: get('timestamp'),
      role: get('role').toLowerCase(),
      name: properName_(get('full_name')),
      email: email,
      affiliation: get('affiliation'),
      timezone: get('timezone'),
      status: (get('status') || 'submitted').toLowerCase(),
      flags: get('flags'),
      poolEnteredAt: get('pool_entered_at'),
      flex: get('mentee_timezone_flex'),
      slots: Number(get('mentor_slots')) || 1,
      stage: get('career_stage'),
      languages: get('languages'),
      experience: get('mentor_experience'),
      focus: get('focus_areas').split(';').map(function (s) { return s.trim(); }).filter(String),
      primary: parseRanked(get('career_topics_primary_ranked')),
      secondary: parseRanked(get('career_topics_secondary_ranked'))
    });
  }
  // Latest application per email wins (re-submissions supersede).
  const byEmail = {};
  rows.forEach(function (a) { byEmail[a.email + '|' + a.role] = a; });
  return Object.keys(byEmail).map(function (k) { return byEmail[k]; });
}

function parseRanked(cell) {
  if (!cell) return [];
  try {
    const arr = JSON.parse(cell);
    if (!Array.isArray(arr)) return [];
    return arr.filter(function (t) {
      return t && t.topic && t.rank >= 1 && t.rank <= 5;
    });
  } catch (e) { return []; }
}

// Rows with two emails bar that specific pairing (§6.8). Rows with ONE email
// (email_b left blank) ban that address from matching entirely.
function readNeverMatch() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(NEVER_MATCH_SHEET);
  const pairs = {}, banned = {};
  if (sheet && sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues().forEach(function (r) {
      const a = String(r[0]).trim().toLowerCase(), b = String(r[1]).trim().toLowerCase();
      if (a && b) { pairs[a + '|' + b] = true; pairs[b + '|' + a] = true; }
      else if (a) { banned[a] = true; }
      else if (b) { banned[b] = true; }
    });
  }
  return { pairs: pairs, banned: banned };
}

/* ---------------- Scoring (§6.2-6.4) ---------------- */

function rankWeight(rank) {
  return RANK_WEIGHTS[rank - 1] || 0;
}

// Per-topic contribution is the geometric mean sqrt(w_mentee * w_mentor),
// not the raw product in the original §6.2 text: the raw product caps at
// 0.226 for a perfect five-for-five match, which contradicts §6.2's own
// "hits 1.00" claim and would leave every match below the §4.7 50% hold
// threshold. The geometric mean keeps rank-position weighting and makes a
// perfect same-rank overlap score exactly 1.00. (ARCHITECTURE.md §6.2 has
// been corrected to match.)
function topicScore(mentee, mentor, secondaryWeight) {
  const offered = {};
  mentor.primary.forEach(function (t) { offered[t.topic] = t.rank; });
  let primaryOverlap = 0, secondaryOverlap = 0;
  mentee.primary.forEach(function (t) {
    if (offered[t.topic]) primaryOverlap += Math.sqrt(rankWeight(t.rank) * rankWeight(offered[t.topic]));
  });
  mentee.secondary.forEach(function (t) {
    if (offered[t.topic]) secondaryOverlap += Math.sqrt(rankWeight(t.rank) * rankWeight(offered[t.topic]));
  });
  return Math.min(1.0, primaryOverlap + secondaryWeight * secondaryOverlap);
}

function focusScore(mentee, mentor) {
  if (!mentee.focus.length || !mentor.focus.length) return 0;
  const a = {}, union = {};
  let inter = 0;
  mentee.focus.forEach(function (f) { a[f] = true; union[f] = true; });
  mentor.focus.forEach(function (f) { if (a[f]) inter++; union[f] = true; });
  return inter / Object.keys(union).length;
}

/* ---------------- Filters (§6.1, §6.7) ---------------- */

function offsetDelta(a, b) {
  const oa = TZ_OFFSETS[a.timezone], ob = TZ_OFFSETS[b.timezone];
  if (oa === undefined || ob === undefined) return null; // unknown: pass, but flag
  return Math.abs(oa - ob);
}

function localityWindow(mentee, settings) {
  if (mentee.flex === 'any') return 99;
  if (mentee.flex === 'within_8') return 8;
  return settings.locality_window_hours;
}

function normalizeAffiliation(s) {
  return String(s).toLowerCase()
    .replace(/university of|institute of|school of|department of|dept\.?|the|institutet|institute|university|hospital|center|centre/g, ' ')
    .replace(/[^a-z0-9]/g, '');
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = [];
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1, cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function institutionConflict(a, b, settings) {
  const na = normalizeAffiliation(a.affiliation), nb = normalizeAffiliation(b.affiliation);
  if (na && nb) {
    if (na === nb) return true;
    if (na.length >= 8 && nb.indexOf(na) !== -1) return true;
    if (nb.length >= 8 && na.indexOf(nb) !== -1) return true;
    const longer = Math.max(na.length, nb.length);
    if (longer > 0 && levenshtein(na, nb) / longer < 0.20) return true;
  }
  const da = a.email.split('@')[1] || '', db = b.email.split('@')[1] || '';
  if (da && da === db && settings.consumer_email_domains.indexOf(da) === -1) return true;
  return false;
}

/* ---------------- Match generation (§6.5-6.6, §7) ---------------- */

// below_by_pts (appended last so older sheets migrate in place): for
// held-below-threshold rows, how many percentage points the pair falls
// short of match_threshold_percent. Blank on proposed rows.
const MATCH_HEADERS = [
  'generated_at', 'mentee_email', 'mentee_name', 'mentor_email', 'mentor_name',
  'score_total_pct', 'score_topic', 'score_focus', 'offset_delta_hours',
  'institution_flag', 'status', 'committee_notes', 'pair_key', 'match_start',
  'below_by_pts'
];

function generateMatches() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const settings = getSettings();
    const applicants = readApplicants();
    const neverMatch = readNeverMatch();
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(MATCHES_SHEET);
    if (!sheet) throw new Error('Run Setup first: "' + MATCHES_SHEET + '" tab is missing.');

    // Existing match rows: preserve committee-owned statuses.
    const existing = sheet.getLastRow() > 1
      ? sheet.getRange(2, 1, sheet.getLastRow() - 1, MATCH_HEADERS.length).getValues()
      : [];
    const statusCol = MATCH_HEADERS.indexOf('status');
    const pairCol = MATCH_HEADERS.indexOf('pair_key');
    const preserved = existing.filter(function (r) {
      return PRESERVED_MATCH_STATUSES.indexOf(String(r[statusCol]).trim().toLowerCase()) !== -1;
    });
    const retiredPairs = {};   // pairs we must not re-propose
    const slotUse = {};        // mentor email -> consumed slots
    preserved.forEach(function (r) {
      retiredPairs[String(r[pairCol])] = true;
      const st = String(r[statusCol]).trim().toLowerCase();
      if (SLOT_CONSUMING_STATUSES.indexOf(st) !== -1) {
        const mentorEmail = String(r[MATCH_HEADERS.indexOf('mentor_email')]).toLowerCase();
        slotUse[mentorEmail] = (slotUse[mentorEmail] || 0) + 1;
      }
    });

    const mentees = applicants.filter(function (a) {
      return a.role === 'mentee' && a.status === 'accepted' && !neverMatch.banned[a.email];
    });
    const mentors = applicants.filter(function (a) {
      return a.role === 'mentor' && a.status === 'accepted' && !neverMatch.banned[a.email] &&
        (Math.min(a.slots, 2) - (slotUse[a.email] || 0)) > 0;
    });

    const now = new Date().toISOString();
    const proposals = [];
    let held = 0;

    // Score every eligible pair once.
    const allPairs = [];
    const takenMentees = {};   // already in a slot-consuming match
    mentees.forEach(function (mentee) {
      // A mentee with a slot-consuming match is already taken care of.
      const menteeTaken = preserved.some(function (r) {
        return String(r[MATCH_HEADERS.indexOf('mentee_email')]).toLowerCase() === mentee.email &&
          SLOT_CONSUMING_STATUSES.indexOf(String(r[statusCol]).trim().toLowerCase()) !== -1;
      });
      if (menteeTaken) { takenMentees[mentee.email] = true; return; }

      const window = localityWindow(mentee, settings);
      mentors.forEach(function (mentor) {
        const pairKey = mentee.email + '|' + mentor.email;
        if (retiredPairs[pairKey] || neverMatch.pairs[mentee.email + '|' + mentor.email]) return;
        const delta = offsetDelta(mentee, mentor);
        if (delta !== null && delta > window) return;
        const conflict = institutionConflict(mentee, mentor, settings);
        if (conflict && !settings.allow_same_institution) return;
        const sTopic = topicScore(mentee, mentor, settings.secondary_topic_weight);
        const sFocus = focusScore(mentee, mentor);
        const total = settings.weight_topic_overlap * sTopic +
                      settings.weight_focus_overlap * sFocus;
        allPairs.push({
          mentee: mentee, mentor: mentor, delta: delta, conflict: conflict,
          sTopic: sTopic, sFocus: sFocus, pct: Math.round(total * 100),
          pairKey: pairKey
        });
      });
    });

    const proposalRow = function (c, status, belowBy) {
      return [
        now, c.mentee.email, c.mentee.name, c.mentor.email, c.mentor.name,
        c.pct, round2(c.sTopic), round2(c.sFocus),
        c.delta === null ? 'unknown' : c.delta,
        c.conflict ? 'FLAG' : '',
        status, '', c.pairKey, '',
        belowBy === undefined ? '' : belowBy
      ];
    };

    // Cross-optimized assignment (min-cost max-flow): maximize the number
    // of mentees matched, then total fit across the whole pool. Exactly one
    // row per mentee; mentor capacity = min(mentor_slots, 2) minus slots
    // already consumed by preserved pairs. Exact-score ties go to the
    // earlier-applied mentee.
    const remaining = {};
    mentors.forEach(function (m) {
      remaining[m.email] = Math.min(m.slots, 2) - (slotUse[m.email] || 0);
    });
    const assigned = assignGlobal_(
      allPairs.filter(function (p) { return p.pct >= settings.match_threshold_percent; }),
      remaining);
    assigned.forEach(function (c) { proposals.push(proposalRow(c, 'proposed')); });

    // Below-threshold mentees: each unassigned mentee gets ONE row - their
    // best remaining option against leftover mentor capacity (also
    // cross-optimized), so no mentor or mentee repeats. below_by_pts shows
    // how far it falls short, for easy hand-promotion calls (§7).
    const assignedMentees = {};
    assigned.forEach(function (c) {
      assignedMentees[c.mentee.email] = true;
      remaining[c.mentor.email] -= 1;
    });
    assignGlobal_(
      allPairs.filter(function (p) {
        return p.pct < settings.match_threshold_percent && !assignedMentees[p.mentee.email];
      }),
      remaining
    ).forEach(function (p) {
      held++;
      proposals.push(proposalRow(p, 'held-below-threshold',
        settings.match_threshold_percent - p.pct));
    });

    // Pool visibility: one 'unmatched' row per accepted person who got no
    // fresh pair this run, with the reason in committee_notes, so Proposed
    // Matches reports the WHOLE pool - not just the pairs. These rows are
    // informational and regenerate every run like proposed/held rows do.
    const inFreshRow = {};
    proposals.forEach(function (p) {
      if (p[1]) inFreshRow[String(p[1]).toLowerCase()] = true;   // mentee_email
      if (p[3]) inFreshRow[String(p[3]).toLowerCase()] = true;   // mentor_email
    });
    let unmatchedCount = 0;
    const unmatchedRow = function (a, note) {
      unmatchedCount++;
      return [
        now,
        a.role === 'mentee' ? a.email : '', a.role === 'mentee' ? a.name : '',
        a.role === 'mentor' ? a.email : '', a.role === 'mentor' ? a.name : '',
        '', '', '', '', '',
        'unmatched', note, '', '', ''
      ];
    };
    mentees.forEach(function (a) {
      if (takenMentees[a.email] || inFreshRow[a.email]) return;
      const hadCandidates = allPairs.some(function (p) { return p.mentee.email === a.email; });
      proposals.push(unmatchedRow(a, hadCandidates
        ? 'mentee waiting: every compatible mentor is already at capacity'
        : 'mentee waiting: no compatible mentors (time zone, institution, or never-match filters)'));
    });
    mentors.forEach(function (a) {
      if (inFreshRow[a.email]) return;
      const open = remaining[a.email] || 0;
      if (open <= 0) return;   // capacity consumed by preserved pairs
      proposals.push(unmatchedRow(a,
        'mentor waiting: ' + open + ' of ' + Math.min(a.slots, 2) +
        ' slot(s) open, no mentee paired to them this run'));
    });

    // Rewrite the sheet: header + preserved + fresh proposals.
    sheet.clearContents();
    sheet.getRange(1, 1, 1, MATCH_HEADERS.length)
      .setValues([MATCH_HEADERS]).setFontWeight('bold');
    const rows = preserved.concat(proposals);
    if (rows.length) {
      sheet.getRange(2, 1, rows.length, MATCH_HEADERS.length).setValues(rows);
    }
    sheet.setFrozenRows(1);

    return {
      written: proposals.length - unmatchedCount, held: held,
      unmatched: unmatchedCount,
      mentees: mentees.length, mentors: mentors.length,
      applicants: applicants, preserved: preserved, proposals: proposals,
      settings: settings
    };
  } finally {
    lock.releaseLock();
  }
}

function round2(x) { return Math.round(x * 100) / 100; }

// Globally optimal mentee->mentor assignment, replacing the old sequential
// greedy. Min-cost max-flow on the bipartite pool: PRIMARY objective is to
// match as many mentees as possible, SECONDARY is to maximize total fit
// among such matchings - so a mentee never "steals" a mentor when an
// alternative arrangement would have matched both. Capacities: 1 per
// mentee, remainingByMentor[email] per mentor (<= 2 program-wide). Exact-
// score ties break toward the earlier-applied mentee via an epsilon cost
// too small to ever outweigh a real score difference.
function assignGlobal_(pairs, remainingByMentor) {
  if (!pairs.length) return [];
  const menteeIdx = {}, mentorIdx = {}, mentees = [], mentors = [];
  pairs.forEach(function (p) {
    if (!(p.mentee.email in menteeIdx)) { menteeIdx[p.mentee.email] = mentees.length; mentees.push(p.mentee); }
    if (!(p.mentor.email in mentorIdx)) { mentorIdx[p.mentor.email] = mentors.length; mentors.push(p.mentor); }
  });
  const N = 2 + mentees.length + mentors.length;
  const S = 0, T = N - 1;
  const menteeNode = function (i) { return 1 + i; };
  const mentorNode = function (j) { return 1 + mentees.length + j; };

  // Edge arrays; e^1 is always e's reverse edge.
  const to = [], cap = [], cost = [], nxt = [], head = [];
  for (let n = 0; n < N; n++) head.push(-1);
  const addEdge = function (u, v, c, w) {
    to.push(v); cap.push(c); cost.push(w); nxt.push(head[u]); head[u] = to.length - 1;
    to.push(u); cap.push(0); cost.push(-w); nxt.push(head[v]); head[v] = to.length - 1;
  };

  // Application-order ranks for the tie-break epsilon.
  const order = mentees.map(function (_, i) { return i; }).sort(function (a, b) {
    const ta = new Date(mentees[a].timestamp).getTime() || 0;
    const tb = new Date(mentees[b].timestamp).getTime() || 0;
    return ta - tb;
  });
  const tieRank = {};
  order.forEach(function (idx, rank) { tieRank[idx] = rank; });

  mentees.forEach(function (_, i) { addEdge(S, menteeNode(i), 1, 0); });
  mentors.forEach(function (m, j) {
    const rem = remainingByMentor[m.email] || 0;
    if (rem > 0) addEdge(mentorNode(j), T, rem, 0);
  });
  // Cost scale: 1 fit point = 100000 units; the per-edge tie epsilon stays
  // under ~1000 total across any solution, so it can never flip a choice
  // that differs by a real point.
  const pairByEdge = {};
  pairs.forEach(function (p) {
    const i = menteeIdx[p.mentee.email], j = mentorIdx[p.mentor.email];
    pairByEdge[to.length] = p;
    addEdge(menteeNode(i), mentorNode(j), 1, (100 - p.pct) * 100000 + tieRank[i]);
  });

  // Successive shortest augmenting paths (SPFA). All costs >= 0 and the
  // graph is tiny (pool-sized), so this is instant at our scale.
  for (;;) {
    const dist = [], inQueue = [], prevEdge = [];
    for (let n = 0; n < N; n++) { dist.push(Infinity); inQueue.push(false); prevEdge.push(-1); }
    dist[S] = 0;
    const queue = [S]; inQueue[S] = true;
    while (queue.length) {
      const u = queue.shift(); inQueue[u] = false;
      for (let e = head[u]; e !== -1; e = nxt[e]) {
        if (cap[e] > 0 && dist[u] + cost[e] < dist[to[e]]) {
          dist[to[e]] = dist[u] + cost[e];
          prevEdge[to[e]] = e;
          if (!inQueue[to[e]]) { inQueue[to[e]] = true; queue.push(to[e]); }
        }
      }
    }
    if (dist[T] === Infinity) break;
    let v = T;             // augment by 1 (every mentee edge has capacity 1)
    while (v !== S) {
      const e = prevEdge[v];
      cap[e] -= 1; cap[e ^ 1] += 1;
      v = to[e ^ 1];
    }
  }

  const chosen = [];
  Object.keys(pairByEdge).forEach(function (k) {
    const e = Number(k);
    if (cap[e] === 0) chosen.push(pairByEdge[e]);   // capacity used = picked
  });
  return chosen;
}

// Title-case names that arrive ALL CAPS or all lowercase, so generated
// emails never shout ("NHUNG DINH" -> "Nhung Dinh", "o'brien" ->
// "O'Brien", "JEAN-LUC" -> "Jean-Luc"). Mixed-case names are left exactly
// as typed, so "McLean" and "van der Berg" survive untouched.
function properName_(raw) {
  const s = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!s) return s;
  const hasLower = /[a-zà-öø-ÿ]/.test(s);
  const hasUpper = /[A-ZÀ-ÖØ-Þ]/.test(s);
  if (hasLower && hasUpper) return s;
  return s.toLowerCase().replace(
    /(^|[\s\-'.])([a-zà-öø-ÿ])/g,
    function (m, sep, ch) { return sep + ch.toUpperCase(); });
}

/* ---------------- Committee digest (§7) ---------------- */

function sendCommitteeDigest(result, extra) {
  extra = extra || {};
  const applicants = result.applicants;
  const settings = result.settings;
  const now = Date.now();
  const days = function (ts) {
    const t = new Date(ts).getTime();
    return isNaN(t) ? null : Math.floor((now - t) / 86400000);
  };

  const submitted = applicants.filter(function (a) { return a.status === 'submitted'; });
  const unresponsiveParked = applicants.filter(function (a) { return a.status === 'unresponsive'; });

  // People sitting in the pool 2+ weeks with nothing sent to them: candidates
  // for a personal note or a manual below-threshold match. The timer resets
  // whenever someone re-enters the pool (pool_entered_at is re-stamped).
  const poolWaiting = [];
  applicants.forEach(function (a) {
    if (a.status !== 'accepted') return;
    const d = days(a.poolEnteredAt || a.timestamp);
    if (d !== null && d >= settings.pool_wait_flag_days) {
      poolWaiting.push(a.role + ' ' + a.name + ' <' + a.email + '> - ' + d +
        ' days in pool with nothing sent');
    }
  });

  const lines = [];
  lines.push('ISEV-SNEV Mentorship - nightly matching digest');
  lines.push('');
  lines.push('Pool: ' + result.mentors + ' accepted mentor(s), ' +
             result.mentees + ' accepted mentee(s) seeking a match.');
  lines.push('Fresh proposals written tonight: ' + result.written +
             (result.held ? ' (' + result.held + ' held below the ' +
              settings.match_threshold_percent + '% threshold)' : ''));
  if (result.unmatched) {
    lines.push('Still unmatched in the pool: ' + result.unmatched +
      ' - listed as "unmatched" rows in Proposed Matches, with the reason.');
  }
  if (submitted.length) {
    lines.push('');
    lines.push('AWAITING REVIEW (' + submitted.length + ') - set status to accepted/declined/ineligible:');
    submitted.forEach(function (a) {
      lines.push('  - ' + a.role + ': ' + a.name + ' <' + a.email + '>' +
        (a.flags ? '  *** ' + a.flags + ' ***' : ''));
    });
  }
  if (poolWaiting.length) {
    lines.push('');
    lines.push('*** IN POOL ' + settings.pool_wait_flag_days + '+ DAYS, NOTHING SENT - reach out with expected dates, or make a manual below-threshold match ***');
    poolWaiting.forEach(function (s) { lines.push('  - ' + s); });
  }
  if (unresponsiveParked.length) {
    lines.push('');
    lines.push('UNRESPONSIVE - parked until an admin sets status back to accepted, or bans them (Never Match tab, single email = ban):');
    unresponsiveParked.forEach(function (a) {
      lines.push('  - ' + a.role + ' ' + a.name + ' <' + a.email + '>');
    });
  }
  const rounds = extra.rounds || {};
  if ((extra.roundsStarted || []).length) {
    lines.push('');
    lines.push('BLINDED PROFILES SENT (2-week round started, out of pool):');
    extra.roundsStarted.forEach(function (s) { lines.push('  - ' + s); });
  }
  if ((rounds.returned || []).length) {
    lines.push('');
    lines.push('ROUND EXPIRED - responded, no mutual match, back in the pool (emailed):');
    rounds.returned.forEach(function (s) { lines.push('  - ' + s); });
  }
  if ((rounds.unresponsive || []).length) {
    lines.push('');
    lines.push('ROUND EXPIRED - no response, newly parked as unresponsive:');
    rounds.unresponsive.forEach(function (s) { lines.push('  - ' + s); });
  }
  // ---- Lifecycle sections (present when the full pipeline ran) ----
  const auto = extra.auto || { approved: [], compactsSent: [] };
  if (auto.approved.length) {
    lines.push('');
    lines.push('AUTO-APPROVED (auto_send_compacts is TRUE) - compacts sent the same night:');
    auto.approved.forEach(function (pk) { lines.push('  - ' + pk); });
  } else if (result.written) {
    lines.push('');
    lines.push('PROPOSED PAIRS AWAITING YOUR APPROVAL - set each row to admin-approved to send its compacts.');
    lines.push('(Once you trust the matcher, set auto_send_compacts to TRUE in Settings to skip this step.)');
    result.proposals.forEach(function (p) {
      if (String(p[10]) !== 'proposed') return;
      lines.push('  - ' + p[2] + ' <-> ' + p[4] + ' (' + p[5] + '% fit)');
    });
  }
  if ((extra.ineligibleSent || []).length) {
    lines.push('');
    lines.push('INELIGIBILITY NOTICES SENT (admin set status to ineligible; emailed once, stamped in ineligible_emailed_at):');
    extra.ineligibleSent.forEach(function (e) { lines.push('  - ' + e); });
  }
  const heldRows = (result.proposals || []).filter(function (p) {
    return String(p[10]) === 'held-below-threshold';
  });
  if (heldRows.length) {
    lines.push('');
    lines.push('HELD BELOW THE ' + settings.match_threshold_percent +
      '% THRESHOLD - best available option per unmatched mentee; set a row to admin-approved to hand-promote it:');
    heldRows.forEach(function (p) {
      lines.push('  - ' + p[2] + ' <-> ' + p[4] + ' (' + p[5] + '% fit, ' +
        p[14] + ' pts short)');
    });
  }
  const exp = extra.expiry || {};
  if ((exp.returned || []).length) {
    lines.push('');
    lines.push('COMPACT EXPIRED - they signed but the counterpart never did; back in the pool (emailed):');
    exp.returned.forEach(function (s) { lines.push('  - ' + s); });
  }
  if ((exp.unresponsive || []).length) {
    lines.push('');
    lines.push('COMPACT EXPIRED - never signed, newly parked as unresponsive:');
    exp.unresponsive.forEach(function (s) { lines.push('  - ' + s); });
  }
  const life = extra.lifecycle || {};
  if ((life.compactsSent || []).length) {
    lines.push('');
    lines.push('COMPACTS SENT (approved pairs now signing): ' + life.compactsSent.length + ' pair(s).');
  }
  if ((life.activated || []).length) {
    lines.push('');
    lines.push('ACTIVATED - both signed, introduced, 12-month clock started:');
    life.activated.forEach(function (pk) { lines.push('  - ' + pk); });
  }
  if ((life.surveysSent || []).length) {
    lines.push('');
    lines.push('SURVEYS SENT: ' + life.surveysSent.join(', '));
  }
  if ((life.reminders || []).length) {
    lines.push('');
    lines.push('REMINDERS SENT (1 week, no response): ' + life.reminders.join('; '));
  }
  if ((life.stalled || []).length) {
    lines.push('');
    lines.push('*** UNRESPONSIVE 2+ WEEKS - needs committee follow-up ***');
    life.stalled.forEach(function (s) { lines.push('  - ' + s); });
  }
  if ((extra.retired || []).length) {
    lines.push('');
    lines.push('POOL CHANGES: ' + extra.retired.join('; '));
  }

  lines.push('');
  lines.push('Review everything here: ' + SpreadsheetApp.getActiveSpreadsheet().getUrl());

  // Skip the email only when there is truly nothing to say.
  const lifecycleNews = (life.compactsSent || []).length ||
    (life.activated || []).length || (life.reminders || []).length ||
    (life.stalled || []).length || (life.surveysSent || []).length ||
    (extra.retired || []).length || auto.approved.length ||
    (exp.returned || []).length || (exp.unresponsive || []).length ||
    (extra.ineligibleSent || []).length;
  if (!result.written && !submitted.length && !poolWaiting.length &&
      !unresponsiveParked.length && !lifecycleNews) return;

  sendMail_(DIGEST_EMAIL,
    'Mentorship digest: ' + result.written + ' new proposal(s), ' +
    (auto.approved.length ? auto.approved.length + ' auto-approved, ' : '') +
    submitted.length + ' awaiting review',
    lines.join('\n'), DIGEST_EMAIL);
}

// GmailApp (not MailApp): sends through the real Gmail account, so messages
// carry its reputation, land in its Sent folder, and show a proper sender
// name - MailApp mail is far more likely to be spam-foldered.
function sendMail_(to, subject, body, replyTo) {
  GmailApp.sendEmail(to, subject, body, {
    name: 'ISEV-SNEV Mentorship Committee',
    replyTo: replyTo || DIGEST_EMAIL
  });
}


/* --------- doGet: JSON API for matches.html ---------
   GET ?action=profiles&t=<token>          -> the candidate set (anonymized)
   GET ?action=interest&t=<token>&picks=A,B -> record picks + notify committee
   NOTE: adding doGet requires redeploying the web app IN PLACE
   (Deploy -> Manage deployments -> edit -> New version). */

// Also defined in the form-handler file; duplicate *function* declarations
// are harmless in Apps Script (unlike duplicate consts), and defining it
// here keeps the engine self-sufficient if the handler is older.
function jsonReply_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    if (p.action === 'compact') return serveCompact_(p);
    if (p.action === 'sign') return signCompact_(p);
    if (p.action === 'survey') return serveSurvey_(p);
    if (p.action === 'survey_submit') return submitSurvey_(p);
    if (p.action === 'meetcheck') return recordMeetCheck_(p);
    return jsonReply_({ ok: true, service: MENTORSHIP_PROGRAM });
  } catch (err) {
    return jsonReply_({ ok: false, error: String(err) });
  }
}


/* ---------------- Lifecycle automation ----------------
   Statuses on the applications sheet:
     accepted        in the matching pool
     matched-pending admin-approved pair, compact phase - OUT of the pool
     matched         active pair - OUT of the pool
   A mentor only leaves the pool when ALL their mentor_slots are consumed.
   The matched_with column records counterpart email(s). */

function matchRows_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MATCHES_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return { sheet: sheet, rows: [] };
  return {
    sheet: sheet,
    rows: sheet.getRange(2, 1, sheet.getLastRow() - 1, MATCH_HEADERS.length).getValues()
  };
}
function mcol_(name) { return MATCH_HEADERS.indexOf(name); }

// Step 1: reflect committee approvals in the applications sheet so the
// matcher (step 4) no longer sees those people as available.
function retireMatchedFromPool_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const m = matchRows_();
  const consuming = {};   // email -> {statuses:[], partners:[]}
  m.rows.forEach(function (r) {
    const st = String(r[mcol_('status')]).trim().toLowerCase();
    if (SLOT_CONSUMING_STATUSES.indexOf(st) === -1) return;
    [['mentee_email', 'mentor_email'], ['mentor_email', 'mentee_email']].forEach(function (pair) {
      const email = String(r[mcol_(pair[0])]).toLowerCase();
      if (!consuming[email]) consuming[email] = { statuses: [], partners: [] };
      consuming[email].statuses.push(st);
      consuming[email].partners.push(String(r[mcol_(pair[1])]).toLowerCase());
    });
  });

  const apps = ss.getSheets()[APPLICATIONS_SHEET_INDEX];
  if (apps.getLastRow() < 2) return [];
  const values = apps.getDataRange().getValues();
  const headers = values[0].map(String);
  const cEmail = headers.indexOf('email'), cRole = headers.indexOf('role'),
        cStatus = headers.indexOf('status'), cSlots = headers.indexOf('mentor_slots'),
        cWith = headers.indexOf('matched_with');
  if (cStatus === -1) return [];
  const changed = [];
  for (let i = 1; i < values.length; i++) {
    const email = String(values[i][cEmail] || '').trim().toLowerCase();
    const hit = consuming[email];
    if (!hit) continue;
    const role = String(values[i][cRole] || '').toLowerCase();
    const slots = Math.min(Number(values[i][cSlots]) || 1, 2);  // program cap: 2
    // Mentors keep pooling until full; mentees retire on their first pair.
    const full = role === 'mentor' ? hit.partners.length >= slots : true;
    const allActive = hit.statuses.every(function (s) { return s === 'active'; });
    const target = full ? (allActive ? 'matched' : 'matched-pending')
                        : String(values[i][cStatus] || '').toLowerCase();
    const current = String(values[i][cStatus] || '').toLowerCase();
    if (target !== current &&
        ['accepted', 'reviewing-matches', 'matched-pending', 'matched'].indexOf(current) !== -1) {
      apps.getRange(i + 1, cStatus + 1).setValue(target);
      changed.push(email + ': ' + current + ' -> ' + target);
    }
    if (cWith !== -1) {
      const partners = hit.partners.filter(function (p, idx, a) { return a.indexOf(p) === idx; }).join('; ');
      if (String(values[i][cWith] || '') !== partners) {
        apps.getRange(i + 1, cWith + 1).setValue(partners);
      }
    }
  }
  return changed;
}

// Update one applicant's row (matched by email+role) on the applications
// sheet. updates = { column_header: value }.
function updateApplicant_(email, role, updates) {
  const apps = SpreadsheetApp.getActiveSpreadsheet().getSheets()[APPLICATIONS_SHEET_INDEX];
  if (apps.getLastRow() < 2) return false;
  const values = apps.getDataRange().getValues();
  const headers = values[0].map(String);
  const cEmail = headers.indexOf('email'), cRole = headers.indexOf('role');
  let done = false;
  for (let i = 1; i < values.length; i++) {
    if (String(values[i][cEmail] || '').trim().toLowerCase() !== email) continue;
    if (role && String(values[i][cRole] || '').toLowerCase() !== role) continue;
    Object.keys(updates).forEach(function (h) {
      const c = headers.indexOf(h);
      if (c !== -1) apps.getRange(i + 1, c + 1).setValue(updates[h]);
    });
    done = true;
  }
  return done;
}

// Step 0: pool bookkeeping. Anyone sitting in the pool ('accepted') without
// a pool_entered_at stamp gets one now - this is what makes the "waiting
// 2+ weeks" flag work, and it resets automatically when someone re-enters
// the pool (their stamp is cleared whenever they leave it).
function poolBookkeeping_() {
  const apps = SpreadsheetApp.getActiveSpreadsheet().getSheets()[APPLICATIONS_SHEET_INDEX];
  if (apps.getLastRow() < 2) return;
  const values = apps.getDataRange().getValues();
  const headers = values[0].map(String);
  const cStatus = headers.indexOf('status'), cStamp = headers.indexOf('pool_entered_at');
  if (cStatus === -1 || cStamp === -1) return;
  const now = new Date().toISOString();
  for (let i = 1; i < values.length; i++) {
    const st = String(values[i][cStatus] || '').trim().toLowerCase();
    const stamp = String(values[i][cStamp] || '');
    if (st === 'accepted' && !stamp) apps.getRange(i + 1, cStamp + 1).setValue(now);
    if (st !== 'accepted' && stamp) apps.getRange(i + 1, cStamp + 1).setValue('');
  }

  // Retroactive duplicate-email flagging: the form handler stamps repeats at
  // submission time, but rows that predate it (or arrive while the handler
  // is stale) would slip through. Re-derive REPEAT flags across the whole
  // sheet every run. Only cells that are empty or already REPEAT-flags are
  // written, so any manual committee notes in the flags column are kept.
  const cEmail = headers.indexOf('email'), cFlags = headers.indexOf('flags');
  if (cEmail === -1 || cFlags === -1) return;
  const rowsByEmail = {};
  for (let i = 1; i < values.length; i++) {
    const em = String(values[i][cEmail] || '').trim().toLowerCase();
    if (!em) continue;
    if (!rowsByEmail[em]) rowsByEmail[em] = [];
    rowsByEmail[em].push(i + 1);
  }
  for (let i = 1; i < values.length; i++) {
    const em = String(values[i][cEmail] || '').trim().toLowerCase();
    const current = String(values[i][cFlags] || '');
    if (current && current.indexOf('REPEAT') !== 0) continue; // manual note - keep
    const rows = em ? rowsByEmail[em] : null;
    const others = rows ? rows.filter(function (r) { return r !== i + 1; }) : [];
    const want = others.length ? 'REPEAT: same email as row ' + others.join(', ') : '';
    if (want !== current) apps.getRange(i + 1, cFlags + 1).setValue(want);
  }
}

// Step 6 (after generation): start a round for every pool member who has
// fresh 'proposed' rows - both mentees and mentors get their blinded
// profiles automatically, exactly once per round.
// with one reminder per artifact and stall flags for the digest.
function progressLifecycle_() {
  const settings = getSettings();
  const now = Date.now();
  const days = function (iso) {
    const t = new Date(iso).getTime();
    return isNaN(t) ? null : (now - t) / 86400000;
  };
  const report = { compactsSent: [], activated: [], reminders: [], stalled: [], surveysSent: [] };
  const m = matchRows_();

  // 3a. admin-approved -> send compacts + toolkits to both, mark compact-sent
  report.compactsSent = sendCompactsForApproved_();

  // 3b. compact-sent -> active when both parties have signed
  const compacts = tokenSheetRows_(COMPACTS_SHEET, COMPACT_HEADERS);
  const signedByPair = {};
  compacts.rows.forEach(function (r) {
    const pk = String(r[1]);
    if (!signedByPair[pk]) signedByPair[pk] = 0;
    if (String(r[8])) signedByPair[pk]++;   // signed_at
  });
  m.rows.forEach(function (r, i) {
    if (String(r[mcol_('status')]).trim().toLowerCase() !== 'compact-sent') return;
    const pk = String(r[mcol_('pair_key')]);
    if ((signedByPair[pk] || 0) >= 2) {
      activatePair_(m.sheet, i + 2, r);
      report.activated.push(pk);
    }
  });

  // 3c. reminders (one each) + stall flags, across all token artifacts
  const pairStatus = {};
  m.rows.forEach(function (r) {
    pairStatus[String(r[mcol_('pair_key')])] = String(r[mcol_('status')]).trim().toLowerCase();
  });
  const artifacts = [
    { name: 'compact', sheet: COMPACTS_SHEET, headers: COMPACT_HEADERS,
      sentCol: 6, doneCol: 8, remCol: 10, emailCol: 3, nameCol: 4,
      // Only nag while the pair is actually waiting on signatures.
      skip: function (r) { return pairStatus[String(r[1])] !== 'compact-sent'; },
      link: function (t) { return MENTORSHIP_SITE_URL + 'compact.html?t=' + t; },
      what: 'the Mentorship Program Compact (your match is waiting on your signature)' },
    { name: 'survey', sheet: SURVEYS_SHEET, headers: SURVEY_HEADERS,
      sentCol: 6, doneCol: 8, remCol: 9, emailCol: 4, nameCol: 5,
      // meetcheck is one email, one click, no reminder
      skip: function (r) { return String(r[2]) === 'meetcheck'; },
      link: function (t) { return MENTORSHIP_SITE_URL + 'survey.html?t=' + t; },
      what: 'your mentorship survey' }
  ];
  artifacts.forEach(function (a) {
    const t = tokenSheetRows_(a.sheet, a.headers);
    t.rows.forEach(function (r, i) {
      if (String(r[a.doneCol])) return;                  // already responded/signed
      if (a.skip && a.skip(r)) return;                   // round no longer open
      const age = days(String(r[a.sentCol]));
      if (age === null) return;
      const reminders = Number(r[a.remCol]) || 0;
      if (age >= settings.reminder_after_days && reminders < 1) {
        sendMail_(String(r[a.emailCol]),
          MENTORSHIP_PROGRAM + ' - reminder: ' + a.name,
          'Hi ' + (String(r[a.nameCol]) || 'there') + ',\n\n' +
          'A quick reminder about ' + a.what + ':\n' +
          a.link(String(r[0])) + '\n\n' +
          'It takes just a few minutes. If anything is unclear, reply to this ' +
          'email and the committee will help.\n\n- The ISEV-SNEV Mentorship Committee');
        t.sheet.getRange(i + 2, a.remCol + 1).setValue(reminders + 1);
        report.reminders.push(a.name + ': ' + String(r[a.emailCol]));
      }
      if (age >= settings.stalled_after_days) {
        report.stalled.push(a.name + ': ' + String(r[a.emailCol]) +
          ' (' + Math.floor(age) + ' days, no response)');
      }
    });
  });

  // 3d. surveys due: 6-month check-in and 12-month closeout per active pair
  const surveys = tokenSheetRows_(SURVEYS_SHEET, SURVEY_HEADERS);
  const surveyKey = {};
  surveys.rows.forEach(function (r) { surveyKey[String(r[1]) + '|' + String(r[2]) + '|' + String(r[4]).toLowerCase()] = true; });
  m.rows.forEach(function (r) {
    if (String(r[mcol_('status')]).trim().toLowerCase() !== 'active') return;
    const started = days(String(r[mcol_('match_start')]));
    if (started === null) return;
    const pk = String(r[mcol_('pair_key')]);
    // One-click two-week meeting check (recorded via doGet, not survey.html)
    if (started >= settings.meeting_check_after_days) {
      [['mentee', 'mentee_email', 'mentee_name'], ['mentor', 'mentor_email', 'mentor_name']].forEach(function (side) {
        const email = String(r[mcol_(side[1])]).toLowerCase();
        if (surveyKey[pk + '|meetcheck|' + email]) return;
        const token = appendTokenRow_(SURVEYS_SHEET,
          [null, pk, 'meetcheck', side[0], email, String(r[mcol_(side[2])]),
           new Date().toISOString(), '', '', 0, '']);
        const base = ScriptApp.getService().getUrl() +
          '?action=meetcheck&t=' + token + '&a=';
        sendMail_(email,
          MENTORSHIP_PROGRAM + ' - quick check: have you met yet?',
          'Hi ' + String(r[mcol_(side[2])]) + ',\n\n' +
          'It has been two weeks since we introduced you and your match. ' +
          'One-click question - were you able to have your first meeting ' +
          '(or get one on the calendar)?\n\n' +
          'Yes, we met or have one scheduled:\n' + base + 'yes\n\n' +
          'Not yet:\n' + base + 'no\n\n' +
          'That is all - thanks!\n\n- The ISEV-SNEV Mentorship Committee');
        surveyKey[pk + '|meetcheck|' + email] = true;
        report.surveysSent.push('meetcheck: ' + email);
      });
    }

    [['6mo', settings.checkin_after_days], ['12mo', settings.closeout_after_days]].forEach(function (wave) {
      if (started < wave[1]) return;
      [['mentee', 'mentee_email', 'mentee_name'], ['mentor', 'mentor_email', 'mentor_name']].forEach(function (side) {
        const email = String(r[mcol_(side[1])]).toLowerCase();
        if (surveyKey[pk + '|' + wave[0] + '|' + email]) return;
        const token = appendTokenRow_(SURVEYS_SHEET,
          [null, pk, wave[0], side[0], email, String(r[mcol_(side[2])]),
           new Date().toISOString(), '', '', 0, '']);
        sendMail_(email,
          MENTORSHIP_PROGRAM + ' - ' + (wave[0] === '6mo' ? '6-month check-in' : '12-month closeout survey'),
          'Hi ' + String(r[mcol_(side[2])]) + ',\n\n' +
          (wave[0] === '6mo'
            ? 'You are halfway through your mentorship cycle - we would love a 2-minute check-in on how it is going:'
            : 'Your 12-month mentorship cycle is wrapping up - congratulations! Please take ~5 minutes for the closeout survey; it directly shapes the next cycle:') +
          '\n' + MENTORSHIP_SITE_URL + 'survey.html?t=' + token + '\n\n' +
          'Your answers are visible to the program committee only - never to your ' +
          'mentorship counterpart.\n\n- The ISEV-SNEV Mentorship Committee');
        surveyKey[pk + '|' + wave[0] + '|' + email] = true;
        report.surveysSent.push(wave[0] + ': ' + email);
      });
    });
  });

  return report;
}

// Send compact + toolkit emails to both sides of every admin-approved pair
// and advance those rows to compact-sent. Idempotent; called from the
// lifecycle step and again right after auto-approval so compacts go out the
// same night the pair is made.
function sendCompactsForApproved_() {
  const m = matchRows_();
  const settings = getSettings();
  const now = Date.now();
  // Existing compact rows, keyed by pair+person: the idempotency ledger.
  const compacts = tokenSheetRows_(COMPACTS_SHEET, COMPACT_HEADERS);
  const existingByKey = {};
  compacts.rows.forEach(function (r) {
    existingByKey[String(r[1]) + '|' + String(r[3]).toLowerCase()] = r;
  });
  const sentFor = [];
  m.rows.forEach(function (r, i) {
    if (String(r[mcol_('status')]).trim().toLowerCase() !== 'admin-approved') return;
    const pk = String(r[mcol_('pair_key')]);

    // Advance the row FIRST: even if an email fails or the status write is
    // later lost, the send guard below still prevents duplicate emails.
    m.sheet.getRange(i + 2, mcol_('status') + 1).setValue('compact-sent');

    [['mentee', 'mentee_email', 'mentee_name', 'mentor_email'],
     ['mentor', 'mentor_email', 'mentor_name', 'mentee_email']].forEach(function (side) {
      const email = String(r[mcol_(side[1])]).toLowerCase();
      const name = String(r[mcol_(side[2])]);

      // Send-once guard: skip anyone who already has a compact for this
      // pair, unless it sat unsigned past the expiry window (a genuine
      // re-approval after the pair previously dissolved).
      const existing = existingByKey[pk + '|' + email];
      if (existing) {
        const sentAge = (now - new Date(String(existing[6])).getTime()) / 86400000;
        const signed = !!String(existing[8]);
        if (signed || isNaN(sentAge) || sentAge < settings.compact_expiry_days) return;
      }

      try {
        const token = upsertCompact_(pk, side[0], email, name,
          String(r[mcol_(side[3])]).toLowerCase());
        sendCompactEmail_(String(r[mcol_(side[1])]), name, token);
        // Space the two sends so the compact email always lands first
        // in the inbox (same-second sends sort arbitrarily).
        Utilities.sleep(4000);
        sendToolkitEmail_(String(r[mcol_(side[1])]), name, side[0]);
      } catch (err) {
        sendMail_(DIGEST_EMAIL,
          MENTORSHIP_PROGRAM + ' - compact send FAILED for ' + email,
          'Sending the compact/toolkit emails for pair ' + pk + ' to ' + email +
          ' failed:\n\n' + String(err) +
          '\n\nFix the cause, set the pair back to admin-approved, and rerun the pipeline.');
      }
    });
    sentFor.push(pk);
  });
  return sentFor;
}

// Compacts unsigned past compact_expiry_days close out: the pair expires,
// anyone who DID sign returns to the pool (fresh timer + explanatory email),
// anyone who didn't is parked as 'unresponsive' until an admin re-accepts
// them or bans them via the Never Match tab.
function resolveExpiredCompacts_() {
  const settings = getSettings();
  const now = Date.now();
  const report = { returned: [], unresponsive: [] };
  const m = matchRows_();
  const compacts = tokenSheetRows_(COMPACTS_SHEET, COMPACT_HEADERS);
  const byPair = {};
  compacts.rows.forEach(function (r) {
    const pk = String(r[1]);
    if (!byPair[pk]) byPair[pk] = [];
    byPair[pk].push(r);
  });

  m.rows.forEach(function (r, i) {
    if (String(r[mcol_('status')]).trim().toLowerCase() !== 'compact-sent') return;
    const pk = String(r[mcol_('pair_key')]);
    const rows = byPair[pk] || [];
    if (!rows.length) return;
    const signedCount = rows.filter(function (c) { return String(c[8]); }).length;
    if (signedCount >= 2) return;   // activation handles this
    const oldest = Math.min.apply(null, rows.map(function (c) {
      const t = new Date(String(c[6])).getTime();
      return isNaN(t) ? now : t;
    }));
    if ((now - oldest) / 86400000 < settings.compact_expiry_days) return;

    m.sheet.getRange(i + 2, mcol_('status') + 1).setValue('expired');
    rows.forEach(function (c) {
      const email = String(c[3]).toLowerCase(), role = String(c[2]), name = String(c[4]);
      if (String(c[8])) {   // they signed; counterpart never did
        updateApplicant_(email, role, {
          status: 'accepted', pool_entered_at: new Date().toISOString()
        });
        sendMail_(email,
          MENTORSHIP_PROGRAM + ' - back in the matching pool',
          'Hi ' + (name || 'there') + ',\n\n' +
          'Unfortunately your proposed match did not confirm within the two-week ' +
          'window - that happens sometimes.\n\n' +
          'You are back in the matching pool as of today, and you can expect to ' +
          'hear from us again within 1-2 weeks.\n\n' +
          'Questions any time - just reply to this email.\n\n' +
          '- The ISEV-SNEV Mentorship Committee');
        report.returned.push(role + ' ' + email);
      } else {
        updateApplicant_(email, role, { status: 'unresponsive', pool_entered_at: '' });
        report.unresponsive.push(role + ' ' + email);
      }
    });
  });
  return report;
}

function activatePair_(sheet, rowIndex, r) {
  const today = new Date().toISOString().slice(0, 10);
  sheet.getRange(rowIndex, mcol_('status') + 1).setValue('active');
  sheet.getRange(rowIndex, mcol_('match_start') + 1).setValue(today);
  const menteeName = String(r[mcol_('mentee_name')]), mentorName = String(r[mcol_('mentor_name')]);
  const menteeEmail = String(r[mcol_('mentee_email')]), mentorEmail = String(r[mcol_('mentor_email')]);
  const opts = { name: 'ISEV-SNEV Mentorship Committee', replyTo: DIGEST_EMAIL };
  try {
    const pdf = signedCompactPdf_(String(r[mcol_('pair_key')]));
    if (pdf) opts.attachments = [pdf];
  } catch (e) { /* attachment is a nicety - never block the introduction */ }
  GmailApp.sendEmail(menteeEmail + ',' + mentorEmail,
    MENTORSHIP_PROGRAM + ' - meet your match!',
    'Dear ' + menteeName + ' and ' + mentorName + ',\n\n' +
    'Both of you have signed the Mentorship Program Compact - your 12-month ' +
    'mentorship officially starts today. A signed copy is attached for your ' +
    'records.\n\n' +
    '  Mentee: ' + menteeName + ' <' + menteeEmail + '>\n' +
    '  Mentor: ' + mentorName + ' <' + mentorEmail + '>\n\n' +
    'Next step: the mentee schedules the first one-hour video call within the ' +
    'next two weeks. Use the compact checklist you both signed as the agenda ' +
    'for that first meeting - goals, meeting cadence, and communication ' +
    'preferences.\n\nWe will check in at the 6-month mark. Questions any time: ' +
    'just reply to this email.\n\n- The ISEV-SNEV Mentorship Committee',
    opts);
  // Pool status flips (matched-pending -> matched) land on the next daily run.
}

// Render the compact with both recorded signatures as a PDF blob.
function signedCompactPdf_(pairKey) {
  const compacts = tokenSheetRows_(COMPACTS_SHEET, COMPACT_HEADERS);
  const sigs = { mentor: null, mentee: null };
  compacts.rows.forEach(function (r) {
    if (String(r[1]) !== pairKey) return;
    sigs[String(r[2])] = {
      name: String(r[9] || r[4]),
      date: String(r[8]).slice(0, 10)
    };
  });
  const sigRow = function (role) {
    const x = sigs[role];
    return '<tr><td>' + role.charAt(0).toUpperCase() + role.slice(1) + '</td><td>' +
      (x ? x.name : '') + '</td><td>' + (x ? x.date : '') + '</td></tr>';
  };
  const html =
    '<html><head><style>' +
    'body{font-family:Georgia,serif;font-size:11pt;color:#15202b;margin:36pt;}' +
    'h1{font-size:16pt;color:#0f2a44;margin:0 0 4pt;}h2{font-size:12pt;color:#0f2a44;margin:14pt 0 4pt;}' +
    'p,li{line-height:1.45;}ul{margin:4pt 0 8pt 16pt;padding:0;}' +
    'table{border-collapse:collapse;margin-top:16pt;width:100%;}' +
    'th,td{border-bottom:1px solid #999;text-align:left;padding:6pt 12pt 6pt 0;font-size:11pt;}' +
    '</style></head><body>' +
    '<h1>Mentorship Program Compact</h1>' +
    '<p><i>ISEV-SNEV Mentorship Program. This document details the terms of engagement set by the ISEV/SNEV Mentorship Program Committee. The checklist should be revisited by the mentor and mentee together during an initial virtual meeting (~1 hour) to confirm expectations and goals align.</i></p>' +
    '<h2>1. Mentoring goals and objectives</h2><ul>' +
    '<li><b>Mentor:</b> provide guidance on overarching career development - career transitions, professional networking, job search strategies, communication and leadership, long-term career trajectories in the EV field - avoiding advice on the specifics of current research projects.</li>' +
    '<li><b>Mentee:</b> identify personal and professional development areas outside immediate research tasks, aligned with your broader career aspirations.</li>' +
    '<li>Agree on short- and long-term milestones tailored to these career-focused goals.</li></ul>' +
    '<h2>2. Communication guidelines</h2><ul>' +
    '<li>Establish a mutually agreed meeting frequency (the program expectation is roughly bi-monthly - every other month - for one year) and preferred channels.</li>' +
    '<li>Set clear expectations for response times and scheduling flexibility.</li>' +
    '<li>Define a procedure for rescheduling missed sessions.</li></ul>' +
    '<h2>3. Roles and responsibilities</h2><ul>' +
    '<li><b>Mentor:</b> provide guidance based on experience in the EV community; share networking opportunities and best practices.</li>' +
    '<li><b>Mentee:</b> prepare for meetings with specific questions; actively set the agenda for each meeting.</li>' +
    '<li>Success depends on both parties\' active participation.</li></ul>' +
    '<h2>4. Confidentiality and respect</h2><ul>' +
    '<li>Treat all shared information, research ideas, and personal insights as confidential.</li>' +
    '<li>Communicate respectfully and constructively in a non-discriminatory, inclusive, supportive environment.</li></ul>' +
    '<h2>5. Feedback, evaluation, and adaptation</h2><ul>' +
    '<li>Exchange honest, constructive feedback routinely; schedule periodic check-ins against goals; consider keeping session notes.</li></ul>' +
    '<h2>6. Ethics and professional standards</h2><ul>' +
    '<li>Follow the ethical guidelines and code of conduct of the International Society for Extracellular Vesicles (ISEV Bylaws: https://isev.memberclicks.net/assets/ISEV-Bylaws-2025-Revision.pdf).</li>' +
    '<li>Disclose any potential conflicts of interest that might affect the relationship.</li></ul>' +
    '<h2>7. Dispute resolution and support</h2><ul>' +
    '<li>Issues are addressed first between the pair, with mediation from the program committee if needed.</li>' +
    '<li>Either party may end the relationship with prior discussion to allow a smooth transition.</li></ul>' +
    '<h2>8. Commitment &amp; sign-off</h2><ul>' +
    '<li>Both mentor and mentee confirm they have read, understood, and agree to abide by these terms.</li>' +
    '<li>Participation is voluntary, with a shared commitment to making the relationship as enriching as possible.</li></ul>' +
    '<table><tr><th>Role</th><th>Signature</th><th>Date signed</th></tr>' +
    sigRow('mentor') + sigRow('mentee') + '</table>' +
    '</body></html>';
  return Utilities.newBlob(html, 'text/html', 'compact.html')
    .getAs('application/pdf')
    .setName('ISEV-SNEV Mentorship Program Compact - signed.pdf');
}

function sendCompactEmail_(email, name, token) {
  sendMail_(email,
    MENTORSHIP_PROGRAM + ' - you have a match! Please sign the compact',
    'Hi ' + name + ',\n\n' +
    'Great news: the committee has approved a mentorship match for you. ' +
    'The final step before we introduce you to each other is the Mentorship ' +
    'Program Compact - a short agreement both sides sign that sets ' +
    'expectations for the year.\n\n' +
    'Read and sign it here (takes ~3 minutes):\n' +
    MENTORSHIP_SITE_URL + 'compact.html?t=' + token + '\n\n' +
    'Once both of you have signed, we will introduce you by email and your ' +
    '12-month cycle begins.\n\n- The ISEV-SNEV Mentorship Committee');
}

function sendToolkitEmail_(email, name, role) {
  const fileName = role === 'mentor' ? 'Mentor Toolkit.pdf' : 'Mentee Toolkit.pdf';
  let attachment = null;
  const folders = DriveApp.getFoldersByName(TOOLKIT_FOLDER);
  if (folders.hasNext()) {
    const files = folders.next().getFilesByName(fileName);
    if (files.hasNext()) attachment = files.next().getBlob();
  }
  GmailApp.sendEmail(email,
    MENTORSHIP_PROGRAM + ' - your ' + role + ' toolkit',
    'Hi ' + name + ',\n\n' +
    (attachment
      ? 'Attached is your ' + role + ' toolkit - practical guidance for getting ' +
        'the most out of the mentorship year. Skim it before your first meeting.'
      : 'Your ' + role + ' toolkit will follow in a separate email from the ' +
        'committee shortly.') +
    '\n\n- The ISEV-SNEV Mentorship Committee',
    Object.assign({ name: 'ISEV-SNEV Mentorship Committee', replyTo: DIGEST_EMAIL },
      attachment ? { attachments: [attachment] } : {}));
}

function formatOffset_(tz) {
  const o = TZ_OFFSETS[tz];
  if (o === undefined) return 'unspecified';
  return 'UTC' + (o >= 0 ? '+' : '-') + Math.abs(o);
}

// One live link per (role, email): re-sending refreshes the payload but
// keeps the same token, so earlier emails keep working.

/* ---- generic token-sheet helpers (Compacts / Surveys) ---- */

function tokenSheetRows_(sheetName, headers) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() < 2) return { sheet: sheet, rows: [] };
  return { sheet: sheet, rows: sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getValues() };
}

function appendTokenRow_(sheetName, values) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sheet) throw new Error('Run Setup first: "' + sheetName + '" tab is missing.');
  const token = Utilities.getUuid().replace(/-/g, '');
  values[0] = token;
  sheet.appendRow(values);
  return token;
}

// One compact row per (pair, person); re-approving re-sends the same link.
function upsertCompact_(pairKey, role, email, name, counterpartEmail) {
  const t = tokenSheetRows_(COMPACTS_SHEET, COMPACT_HEADERS);
  for (let i = 0; i < t.rows.length; i++) {
    if (String(t.rows[i][1]) === pairKey && String(t.rows[i][3]).toLowerCase() === email) {
      t.sheet.getRange(i + 2, 7).setValue(new Date().toISOString()); // sent_at
      return String(t.rows[i][0]);
    }
  }
  return appendTokenRow_(COMPACTS_SHEET,
    [null, pairKey, role, email, name, counterpartEmail,
     new Date().toISOString(), '', '', '', 0]);
}

function findTokenRow_(sheetName, headers, token) {
  if (!token || String(token).length < 16) return null;
  const t = tokenSheetRows_(sheetName, headers);
  for (let i = 0; i < t.rows.length; i++) {
    if (String(t.rows[i][0]) === String(token)) {
      return { sheet: t.sheet, index: i + 2, values: t.rows[i] };
    }
  }
  return null;
}

/* ---- doGet handlers for compact.html and survey.html ---- */

function serveCompact_(p) {
  const hit = findTokenRow_(COMPACTS_SHEET, COMPACT_HEADERS, p.t);
  if (!hit) return jsonReply_({ ok: false, error: 'invalid_link' });
  hit.sheet.getRange(hit.index, 8).setValue(new Date().toISOString()); // viewed_at
  return jsonReply_({
    ok: true,
    role: String(hit.values[2]),
    name: String(hit.values[4]),
    signed: !!String(hit.values[8]),
    signed_name: String(hit.values[9] || ''),
    match: blindedCounterpart_(String(hit.values[1]),
      String(hit.values[2]), String(hit.values[5]).toLowerCase())
  });
}

// Blinded summary of the person's proposed match for the compact page:
// fit and profile facts only - never name, affiliation, email, or free text.
function blindedCounterpart_(pairKey, myRole, counterpartEmail) {
  const otherRole = myRole === 'mentee' ? 'mentor' : 'mentee';
  const applicants = readApplicants();
  let other = null;
  applicants.forEach(function (a) {
    if (a.role === otherRole && a.email === counterpartEmail) other = a;
  });
  if (!other) return null;
  let fit = null, delta = null;
  matchRows_().rows.forEach(function (r) {
    if (String(r[mcol_('pair_key')]) !== pairKey) return;
    fit = Number(r[mcol_('score_total_pct')]) || null;
    const d = Number(r[mcol_('offset_delta_hours')]);
    if (!isNaN(d)) delta = d;
  });
  return {
    role: otherRole,
    fit: fit,
    delta: delta,
    stage: other.stage || '',
    topics: (other.primary || []).slice()
      .sort(function (a, b) { return a.rank - b.rank; })
      .map(function (t) { return TOPIC_LABELS[t.topic] || t.topic; }),
    focus: other.focus || [],
    languages: other.languages || '',
    tz: formatOffset_(other.timezone)
  };
}

function signCompact_(p) {
  const hit = findTokenRow_(COMPACTS_SHEET, COMPACT_HEADERS, p.t);
  if (!hit) return jsonReply_({ ok: false, error: 'invalid_link' });
  const name = String(p.signed_name || '').trim();
  if (!name || String(p.agree) !== '1') {
    return jsonReply_({ ok: false, error: 'signature_required' });
  }
  if (!String(hit.values[8])) {
    hit.sheet.getRange(hit.index, 9).setValue(new Date().toISOString()); // signed_at
    hit.sheet.getRange(hit.index, 10).setValue(name);                    // signed_name
  }
  // If the counterpart already signed, activate the pair right now instead
  // of waiting for the nightly run.
  const pk = String(hit.values[1]);
  const compacts = tokenSheetRows_(COMPACTS_SHEET, COMPACT_HEADERS);
  const signedCount = compacts.rows.filter(function (r) {
    return String(r[1]) === pk && (String(r[8]) || String(r[0]) === String(p.t));
  }).length;
  let activated = false;
  if (signedCount >= 2) {
    const m = matchRows_();
    m.rows.forEach(function (r, i) {
      if (String(r[mcol_('pair_key')]) === pk &&
          String(r[mcol_('status')]).trim().toLowerCase() === 'compact-sent') {
        activatePair_(m.sheet, i + 2, r);
        activated = true;
      }
    });
  }
  sendMail_(DIGEST_EMAIL,
    MENTORSHIP_PROGRAM + ' - compact signed by ' + hit.values[3],
    hit.values[4] + ' <' + hit.values[3] + '> signed the compact for pair ' + pk +
    (activated ? '\n\nBoth parties have now signed - the pair was activated and introduced automatically.' :
     '\n\nWaiting on the counterpart\'s signature.') +
    '\n\nSheet: ' + SpreadsheetApp.getActiveSpreadsheet().getUrl());
  return jsonReply_({ ok: true, activated: activated });
}

// One-click response to the two-week meeting check. Records the answer,
// stamps the pair row, and alerts the committee on a "not yet".
function recordMeetCheck_(p) {
  const page = function (title, body) {
    return HtmlService.createHtmlOutput(
      '<!doctype html><html><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>' + title + '</title></head>' +
      '<body style="font-family:Georgia,serif;background:#f7f9fb;margin:0;padding:3rem 1rem;">' +
      '<div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #dde5ec;' +
      'border-radius:10px;padding:2rem;">' +
      '<h1 style="color:#0f2a44;margin-top:0;font-size:1.4rem;">' + title + '</h1>' +
      '<p style="color:#15202b;line-height:1.6;">' + body + '</p>' +
      '<p><a href="' + MENTORSHIP_SITE_URL + '" style="color:#0f2a44;">Program home</a></p>' +
      '</div></body></html>');
  };
  const hit = findTokenRow_(SURVEYS_SHEET, SURVEY_HEADERS, p.t);
  if (!hit || String(hit.values[2]) !== 'meetcheck') {
    return page('This link isn\'t valid.',
      'It may have been copied incompletely from the email. If in doubt, just reply to the committee email.');
  }
  const answer = String(p.a) === 'yes' ? 'yes' : 'no';
  const already = String(hit.values[8]);
  if (!already) {
    hit.sheet.getRange(hit.index, 9).setValue(new Date().toISOString());
    hit.sheet.getRange(hit.index, 11).setValue(JSON.stringify({ met: answer }));
    // Stamp the pair row so the answer is visible in Proposed Matches
    const pk = String(hit.values[1]);
    const m = matchRows_();
    m.rows.forEach(function (r, i) {
      if (String(r[mcol_('pair_key')]) !== pk) return;
      const cur = String(r[mcol_('committee_notes')] || '');
      const stamp = '2wk-check ' + hit.values[3] + ': ' + answer;
      m.sheet.getRange(i + 2, mcol_('committee_notes') + 1)
        .setValue(cur ? cur + ' | ' + stamp : stamp);
    });
    if (answer === 'no') {
      sendMail_(DIGEST_EMAIL,
        'ACTION: pair has not met after 2 weeks - ' + pk,
        String(hit.values[5]) + ' (' + String(hit.values[3]) + ', pair ' + pk + ') ' +
        'reported they have NOT had their first meeting yet.\n\n' +
        'Consider checking in with the pair in a week or two to help get the ' +
        'first meeting scheduled.\n\n' +
        'Sheet: ' + SpreadsheetApp.getActiveSpreadsheet().getUrl());
    }
  }
  return answer === 'yes'
    ? page('Great - thanks!', 'Glad the mentorship is underway. Enjoy the year, and remember we check in again around the 6-month mark.')
    : page('Thanks - noted.', 'No problem - scheduling across time zones takes a moment. The committee may check in soon to help get the first meeting on the calendar. If something specific is blocking it, just reply to the committee email.');
}

function serveSurvey_(p) {
  const hit = findTokenRow_(SURVEYS_SHEET, SURVEY_HEADERS, p.t);
  if (!hit) return jsonReply_({ ok: false, error: 'invalid_link' });
  hit.sheet.getRange(hit.index, 8).setValue(new Date().toISOString()); // viewed_at
  return jsonReply_({
    ok: true,
    wave: String(hit.values[2]),
    role: String(hit.values[3]),
    name: String(hit.values[5]).split(' ')[0],
    responded: !!String(hit.values[8])
  });
}

function submitSurvey_(p) {
  const hit = findTokenRow_(SURVEYS_SHEET, SURVEY_HEADERS, p.t);
  if (!hit) return jsonReply_({ ok: false, error: 'invalid_link' });
  let answers;
  try { answers = JSON.parse(p.answers || '{}'); } catch (e) {
    return jsonReply_({ ok: false, error: 'bad_answers' });
  }
  hit.sheet.getRange(hit.index, 9).setValue(new Date().toISOString());   // responded_at
  hit.sheet.getRange(hit.index, 11).setValue(JSON.stringify(answers));   // answers_json
  sendMail_(DIGEST_EMAIL,
    MENTORSHIP_PROGRAM + ' - ' + hit.values[2] + ' survey response from ' + hit.values[4],
    hit.values[5] + ' (' + hit.values[3] + ', pair ' + hit.values[1] + ') responded:\n\n' +
    Object.keys(answers).map(function (k) { return k + ': ' + answers[k]; }).join('\n') +
    '\n\nSheet: ' + SpreadsheetApp.getActiveSpreadsheet().getUrl());
  return jsonReply_({ ok: true });
}

/* ---------------- Weekly snapshot backup ---------------- */

function weeklySnapshot() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const file = DriveApp.getFileById(ss.getId());
  const folders = DriveApp.getFoldersByName(BACKUP_FOLDER);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(BACKUP_FOLDER);

  const stamp = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  file.makeCopy(ss.getName() + ' - backup ' + stamp, folder);

  // Retention: keep the newest BACKUPS_TO_KEEP copies.
  const backups = [];
  const iter = folder.getFiles();
  while (iter.hasNext()) {
    const f = iter.next();
    if (f.getName().indexOf(' - backup ') !== -1) backups.push(f);
  }
  backups.sort(function (a, b) { return b.getDateCreated() - a.getDateCreated(); });
  backups.slice(BACKUPS_TO_KEEP).forEach(function (f) { f.setTrashed(true); });
}
