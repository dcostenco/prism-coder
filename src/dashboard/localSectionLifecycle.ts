/** One save lifecycle for every settings section of the local AI panel, so all of them hold edits, save, settle and
 *  report the same way. A section registers how it renders, what it submits and how its stored value compares. */
export const LOCAL_SECTION_COPY = Object.freeze({
    saving: "Saving…",
    saved: "Saved. No models were loaded.",
    changedElsewhere: "Saved choices were changed elsewhere; showing the stored value.",
    reloadFailedAfterSave: "Saved, but the page could not reload the saved choices. Before another change here, save your other edits, then use Reload saved choices, which discards unsaved edits.",
    reloadFailed: "Reload failed; your edits are kept.",
    // A save without an answer: Reload would discard the edit, so it comes only after a refused second save.
    noAnswer: "The dashboard did not answer in time. Your choices on this page are kept: save again. Only if that save is refused, use Reload saved choices, which discards unsaved edits.",
    readNoAnswer: "The dashboard did not answer in time. Use Check saved connection to read again; unsaved edits are kept.",
    imageNoAnswer: "The dashboard did not answer in time. Use Refresh image models, then review and retry.",
});
/** Settings reads and saves only. Setup actions and the diagnostic keep their own longer limits. */
export const LOCAL_SETTINGS_DEADLINE_MS = 30_000;

/** ES5 to match the dashboard's inline-script compatibility contract.
 *  Section state: save is 'idle', 'posting' or {awaiting: read sequence when the save was accepted}; heldAt is null or the
 *  read sequence at the latest edit or refusal; version is the stored version the shown values came from; outcome is null
 *  or {kind: 'saved'|'refused'|'recovery'}. A section's version moves only when its stored values are adopted. */
export function localSectionScript(): string {
    return `
var localSectionCopy = ${JSON.stringify(LOCAL_SECTION_COPY)};
var localSettingsDeadlineMs = ${LOCAL_SETTINGS_DEADLINE_MS};
var localSections = {};
var localSectionCanManage = false;
var localReloadAt = null;
function localSectionDefine(key, definition) {
    localSections[key] = {definition:definition,save:'idle',heldAt:null,version:'',outcome:null,expected:null,note:''};
    function edited(event) {
        // Choosing a model to add is not an edit of the list yet.
        if (event.target && event.target.hasAttribute && event.target.hasAttribute('data-local-prospective')) return;
        localSectionHold(key);
    }
    var form = document.getElementById(definition.form);
    form.addEventListener('input', edited);
    form.addEventListener('change', edited);
}
function localSectionHeld(key) { return localSections[key].save !== 'idle' || localSections[key].heldAt !== null; }
function localSectionDisabled(key) { return !localSectionCanManage || localSections[key].save !== 'idle'; }
function localSectionShow(key) {
    var section = localSections[key];
    document.getElementById(section.definition.status).textContent = section.save !== 'idle' ? localSectionCopy.saving
        : section.outcome ? section.outcome.text : section.note;
}
function localSectionRefresh(key) { localSections[key].definition.controls(); localSectionShow(key); }
function localSectionHold(key) {
    var section = localSections[key];
    section.heldAt = localCodingReadSequence;
    // After an edit the screen shows a draft, so a message describing the stored value no longer applies.
    if (section.outcome && section.outcome.describesStored) section.outcome = null;
    localSectionShow(key);
}
function localSectionRefuse(key, text) {
    var section = localSections[key];
    section.heldAt = localCodingReadSequence;
    section.outcome = {kind:'refused',text:text};
    localSectionRefresh(key);
}
function localSectionSave(key, value, expected) {
    var section = localSections[key], body = {};
    if (section.save !== 'idle') return Promise.resolve();
    section.save = 'posting';
    section.outcome = null;
    section.expected = expected;
    localSectionRefresh(key);
    body[section.definition.field] = value;
    body.revision = section.version;
    return localCodingRequest(section.definition.path, body, localSettingsDeadlineMs).then(function() {
        section.save = {awaiting:localCodingReadSequence};
        return loadLocalCoding();
    }, function(error) {
        section.save = 'idle';
        localSectionRefuse(key, error.message);
    });
}
function localSectionSettles(section, sequence) { return typeof section.save === 'object' && section.save.awaiting < sequence; }
/** The newest read arrived. Reload eligibility is decided first, then saves settle, then the Reload is consumed. */
function localSectionsApply(data, sequence) {
    var reloadAt = localReloadAt !== null && sequence >= localReloadAt ? localReloadAt : null;
    localSectionCanManage = !!data.canManage;
    Object.keys(localSections).forEach(function(key) {
        var section = localSections[key], definition = section.definition, settles = localSectionSettles(section, sequence);
        if (reloadAt !== null && section.save === 'idle' && (section.heldAt === null || section.heldAt < reloadAt)) {
            section.heldAt = null;
            if (section.outcome && section.outcome.kind !== 'saved') section.outcome = null;
        }
        if (settles) { section.save = 'idle'; section.heldAt = null; }
        var held = localSectionHeld(key), invalid = definition.invalid(data), stored = definition.stored(data);
        // The server substitutes defaults for an unreadable record, so it never confirms a save.
        if (settles) section.outcome = invalid ? null : stored === section.expected
            ? {kind:'saved',text:localSectionCopy.saved,value:stored,describesStored:true}
            : {kind:'recovery',text:localSectionCopy.changedElsewhere,describesStored:true};
        else if (!held && section.outcome && section.outcome.kind === 'saved' && (invalid || stored !== section.outcome.value)) section.outcome = null;
        section.note = definition.note(data);
        definition.render(data, held);
        // Only once the values are on the page: a version without its values could overwrite a newer choice.
        if (!held) section.version = data.revisions && data.revisions[key] || '';
        localSectionRefresh(key);
    });
    if (reloadAt !== null) localReloadAt = null;
}
/** The newest read failed: accepted saves settle without it, edits stay, and a pending Reload is cancelled. */
function localSectionsReadFailed(sequence) {
    Object.keys(localSections).forEach(function(key) {
        var section = localSections[key];
        if (localSectionSettles(section, sequence)) {
            section.save = 'idle';
            section.heldAt = localCodingReadSequence;
            section.outcome = {kind:'recovery',text:localSectionCopy.reloadFailedAfterSave};
        }
        localSectionRefresh(key);
    });
    var reloadPending = localReloadAt !== null && sequence >= localReloadAt;
    if (reloadPending) localReloadAt = null;
    return reloadPending;
}
function localCodingRequest(path, body, deadlineMs, noAnswer) {
    var controller = deadlineMs ? new AbortController() : null;
    var options = body === undefined ? {cache:'no-store'} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)};
    if (controller) options.signal = controller.signal;
    var request = fetch('/api/local-coding' + path, options).then(function(response) {
        return response.json().catch(function(error) { if (response.ok) throw error; return {}; }).then(function(data) {
            if (!response.ok || data.error) throw new Error(data.error || 'Local coding request failed.');
            return data;
        });
    });
    if (!controller) return request;
    return new Promise(function(resolve, reject) {
        var timer = setTimeout(function() { reject(new Error(noAnswer || localSectionCopy.noAnswer)); controller.abort(); }, deadlineMs);
        request.then(function(data) { clearTimeout(timer); resolve(data); }, function(error) { clearTimeout(timer); reject(error); });
    });
}
`;
}
