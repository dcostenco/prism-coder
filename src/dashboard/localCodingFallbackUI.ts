import { LOCAL_CODING_TUNING_FIELDS } from "../utils/localCodingTuning.js";

/** Dashboard texts. Kept in one object so the page and its tests read the same words. */
export const LOCAL_FALLBACK_COPY = Object.freeze({
    intro: "If a saved oMLX role model cannot start, Prism tries these models in order. Only a refusal before any generation has started moves on: the model is not offered by the server, its context is too small, memory is short after idle models are reclaimed, or the server did not admit the request. A task that names its own model never falls back, and nothing is replaced once generation has started.",
    admission: "The numbers are what the server reports and the memory available now. They are the inputs to admission, not a promise that a model will fit.",
    empty: "No fallback models saved. A saved model that cannot start is refused.",
    limit: "The list is at its limit. Raise the limit under Tuning to add more.",
    none: "No other model with a known size and context is available.",
    overLimit: "The list is over its limit. Remove models to save it, or raise the limit under Tuning.",
    draftedPrimary: "This is the primary model for this role. Remove it before saving.",
    elsewhere: "The current execution assignment uses another runtime. Requests that choose oMLX explicitly can use these fallbacks when they use a saved oMLX model.",
    primarySkipped: "The primary model a request selects is always skipped, including when an explicit backend overrides the execution assignment.",
    invalid: "The stored fallback list could not be read. It is ignored until you save a new one.",
    keepLoadedIntro: "After a request, Prism unloads each model that request served, whatever its role: the saved coder or reviewer, a fallback, or the safety model that read the request. This applies to oMLX and to Ollama alike, so an Ollama model is loaded again from disk for the next request unless you tick Keep loaded for it. Tick Keep loaded to leave a model in memory instead. A model the server has pinned is never unloaded, and a model that another request is using is left as it is. The result of the request does not change either way.",
    keepLoadedEmpty: "No models to choose from. Models the server lists, and the ones saved above, appear here.",
    keepLoadedInvalid: "The stored keep-loaded choices could not be read, so no model is kept loaded: every model is unloaded after each request until you save new choices.",
    tuningIntro: "Tuning values apply to new requests without a restart. Each has a bound that is checked when saving and again when read. The memory reserve can be raised but never below its floor.",
    tuningEmpty: "Enter a number for every tuning value, then save.",
    tuningInvalid: "The stored tuning values could not be read. Defaults apply until you save.",
    classifierIntro: "The safety model screens requests before a local model writes. Choose one of the models your oMLX server lists (the same list the roles and fallbacks use). Without a choice, oMLX coding and review are refused.",
    classifierUnqualified: "This model is not qualified as a safety classifier. You can still use it: every result then says classifier_qualified=false.",
    ollamaClassifierIntro: "The safety model screens requests before a local model writes. Choose one of the models Ollama lists as installed. When none is chosen, the installed shipped classifier is used, as before.",
    ollamaClassifierUnavailable: "The saved Ollama safety model is not installed now. It is not replaced: until you install it again or choose another one, no local model answers a request that has to be checked first.",
    ollamaClassifierNone: "No safety model is installed. Until you install Prism's own or choose one of the installed models here, no local model answers a request that has to be checked first. To install it: ",
    thinkingIntro: "Thinking makes the local coder reason before it answers: slower, and it uses more tokens. Auto keeps each backend's default (Ollama: the model's; oMLX: its model settings). Applies only to coding calls that do not choose thinking themselves. On Ollama, On needs a model with the thinking capability: it is not saved while a saved Ollama coder model reports none, and a call on such a model runs as Auto and says so in its result. On oMLX, On needs a thinking budget in the model's oMLX settings, or an answer that is all reasoning is refused think_only.",
    thinkingInvalid: "The stored coder thinking choice could not be read. Auto applies until you save one.",
    classifierServerDown: "The oMLX server did not answer, so its models cannot be listed. Start it (prism local start), then reload this page to choose a safety model.",
    classifierUnavailable: "The saved safety model is not listed by the server now. It is not replaced: oMLX coding and review are refused until it is listed again or you choose another model.",
    classifierDraftUnavailable: "The chosen safety model is not listed by the server now, so it cannot be saved.",
    ollamaClassifierDraftUnavailable: "The chosen Ollama safety model is not installed now, so it cannot be saved.",
    classifierInvalid: "The stored safety model is not a valid model ID. None is selected until you save one.",
    classifierNone: "Not selected",
    classifierEnvironment: "Set by the PRISM_OMLX_CLASSIFIER_MODEL environment variable. It is read-only here and wins over any saved choice.",
    classifierPolicy: "Fixed by an operator safety policy. It is read-only here.",
});
const TUNING_LABELS: Record<typeof LOCAL_CODING_TUNING_FIELDS[number], { label: string; unit: string; help: string }> = {
    maxFallbacks: { label: "Fallback models per role", unit: "", help: "The most fallback models tried after the saved model." },
    primaryRetryWaitMs: { label: "Wait before retrying the saved model", unit: "ms", help: "When the server was busy or did not admit the saved model, Prism waits once and tries it again before any fallback. The wait holds the device, so other local calls queue." },
    primaryRetryCount: { label: "Retries of the saved model", unit: "", help: "How many times the saved model is retried (0 turns the retry off)." },
    minRemainingBudgetMs: { label: "Least time left to try a fallback", unit: "ms", help: "A fallback is tried only if at least this much of the request time is left." },
    classifierReadTimeoutMs: { label: "Safety model read timeout", unit: "ms", help: "The longest one safety-model read may take. It never changes Ollama." },
    classifierLoadTimeoutMs: { label: "Safety model load allowance (oMLX only)", unit: "ms", help: "Extra time added to a safety-model read while that model is not yet in memory. 0 adds none. With the read timeout it may not exceed 15 minutes." },
    reserveBytes: { label: "Memory reserve", unit: "GiB", help: "Free memory required before a model starts. It can be raised, never lowered below the floor." },
};

export function localCodingFallbackPanelHTML(): string {
    return `<section aria-labelledby="local-fallback-title" style="margin-top:24px">
      <h3 class="setting-section" id="local-fallback-title">Fallback models</h3>
      <p class="setting-desc">${LOCAL_FALLBACK_COPY.intro}</p>
      <p class="setting-desc">${LOCAL_FALLBACK_COPY.admission}</p>
      <form id="local-fallback-form" onsubmit="saveLocalFallbacks(event)" style="display:grid;gap:14px;margin-top:14px">
        ${["coder", "reviewer"].map(role => `<fieldset style="min-width:0;border:1px solid var(--border-glass);border-radius:8px;padding:12px;display:grid;gap:10px"><legend class="setting-label">${role === "coder" ? "Coder" : "Reviewer"} fallbacks</legend>
          <ol id="local-fallback-${role}-list" style="margin:0;padding-left:20px;display:grid;gap:8px"></ol>
          <label class="setting-label" for="local-fallback-${role}-add">Add a model</label>
          <div class="skill-actions" style="flex-wrap:wrap"><select class="setting-select" id="local-fallback-${role}-add" data-local-prospective style="flex:1;min-width:0" disabled></select><button class="skill-upload-btn" id="local-fallback-${role}-add-button" type="button" onclick="addLocalFallback('${role}')" disabled>Add</button></div>
          <p class="setting-desc" id="local-fallback-${role}-detail" style="margin:0;overflow-wrap:anywhere" role="status"></p>
        </fieldset>`).join("")}
        <div class="skill-actions" style="flex-wrap:wrap"><button class="skill-save-btn" id="local-fallback-save" type="submit" disabled>Save fallback models</button></div>
        <p class="setting-desc" id="local-fallback-status" aria-live="polite"></p>
      </form></section>
      <section aria-labelledby="local-keep-loaded-title" style="margin-top:24px">
      <h3 class="setting-section" id="local-keep-loaded-title">Keep loaded</h3>
      <p class="setting-desc">${LOCAL_FALLBACK_COPY.keepLoadedIntro}</p>
      <form id="local-keep-loaded-form" onsubmit="saveLocalKeepLoaded(event)" style="display:grid;gap:10px;margin-top:14px">
        <div class="setting-label">oMLX models</div>
        <div id="local-keep-loaded-list" style="display:grid;gap:8px"></div>
        <div class="setting-label">Ollama models (installed)</div>
        <div id="local-keep-loaded-ollama-list" style="display:grid;gap:8px"></div>
        <div class="skill-actions" style="flex-wrap:wrap"><button class="skill-save-btn" id="local-keep-loaded-save" type="submit" disabled>Save keep loaded</button></div>
        <p class="setting-desc" id="local-keep-loaded-status" aria-live="polite"></p>
      </form></section>
      <section aria-labelledby="local-tuning-title" style="margin-top:24px">
      <h3 class="setting-section" id="local-tuning-title">Tuning</h3>
      <p class="setting-desc">${LOCAL_FALLBACK_COPY.tuningIntro}</p>
      <form id="local-tuning-form" onsubmit="saveLocalTuning(event)" style="display:grid;gap:12px;margin-top:14px">
        ${LOCAL_CODING_TUNING_FIELDS.map(field => `<label class="setting-label" for="local-tuning-${field}">${TUNING_LABELS[field].label}${TUNING_LABELS[field].unit ? " (" + TUNING_LABELS[field].unit + ")" : ""}</label>
          <input class="setting-input" id="local-tuning-${field}" type="number" step="${field === "reserveBytes" ? "0.5" : "1"}" style="width:100%;max-width:100%" disabled>
          <p class="setting-desc" id="local-tuning-${field}-help" style="margin:0">${TUNING_LABELS[field].help}</p>`).join("")}
        <div class="skill-actions" style="flex-wrap:wrap"><button class="skill-save-btn" id="local-tuning-save" type="submit" disabled>Save tuning</button></div>
        <p class="setting-desc" id="local-tuning-status" aria-live="polite"></p>
      </form></section>
      <section aria-labelledby="local-classifier-title" style="margin-top:24px">
      <h3 class="setting-section" id="local-classifier-title">Safety model</h3>
      <p class="setting-desc">${LOCAL_FALLBACK_COPY.classifierIntro}</p>
      <form id="local-classifier-form" onsubmit="saveLocalClassifier(event)" style="display:grid;gap:12px;margin-top:14px">
        <label class="setting-label" for="local-classifier-select">oMLX safety model</label>
        <select class="setting-select" id="local-classifier-select" style="width:100%;max-width:100%" disabled></select>
        <p class="setting-desc" id="local-classifier-detail" style="margin:0;overflow-wrap:anywhere" role="status"></p>
        <div class="skill-actions" style="flex-wrap:wrap"><button class="skill-save-btn" id="local-classifier-save" type="submit" disabled>Save safety model</button></div>
        <p class="setting-desc" id="local-classifier-status" aria-live="polite"></p>
      </form></section>
      <section aria-labelledby="local-ollama-classifier-title" style="margin-top:24px">
      <h3 class="setting-section" id="local-ollama-classifier-title">Ollama safety model</h3>
      <p class="setting-desc">${LOCAL_FALLBACK_COPY.ollamaClassifierIntro}</p>
      <form id="local-ollama-classifier-form" onsubmit="saveLocalOllamaClassifier(event)" style="display:grid;gap:12px;margin-top:14px">
        <label class="setting-label" for="local-ollama-classifier-select">Ollama safety model</label>
        <select class="setting-select" id="local-ollama-classifier-select" style="width:100%;max-width:100%" disabled></select>
        <p class="setting-desc" id="local-ollama-classifier-detail" style="margin:0;overflow-wrap:anywhere" role="status"></p>
        <div class="skill-actions" style="flex-wrap:wrap"><button class="skill-save-btn" id="local-ollama-classifier-save" type="submit" disabled>Save Ollama safety model</button></div>
        <p class="setting-desc" id="local-ollama-classifier-status" aria-live="polite"></p>
      </form></section>
      <section aria-labelledby="local-coder-thinking-title" style="margin-top:24px">
      <h3 class="setting-section" id="local-coder-thinking-title">Coder thinking</h3>
      <p class="setting-desc">${LOCAL_FALLBACK_COPY.thinkingIntro}</p>
      <form id="local-coder-thinking-form" onsubmit="saveLocalCoderThinking(event)" style="display:grid;gap:12px;margin-top:14px">
        <label class="setting-label" for="local-coder-thinking-select">Coder thinking</label>
        <select class="setting-select" id="local-coder-thinking-select" style="width:100%;max-width:100%" disabled>
          <option value="auto">Auto</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
        <div class="skill-actions" style="flex-wrap:wrap"><button class="skill-save-btn" id="local-coder-thinking-save" type="submit" disabled>Save coder thinking</button></div>
        <p class="setting-desc" id="local-coder-thinking-status" aria-live="polite"></p>
      </form></section>`;
}

/** ES5 to match the dashboard's inline-script compatibility contract. */
export function localCodingFallbackScript(): string {
    return `
var localFallbackCopy = ${JSON.stringify(LOCAL_FALLBACK_COPY)};
var localFallbackFields = ${JSON.stringify(LOCAL_CODING_TUNING_FIELDS)};
var localFallbackState = {lists:{coder:[],reviewer:[]},primaries:{},elsewhere:{},limit:0,inventory:[],memory:null,reserve:0,invalid:false};
function localFallbackGiB(bytes) { return Number.isSafeInteger(bytes) && bytes >= 0 ? (bytes / Math.pow(1024, 3)).toFixed(1) + ' GiB' : 'unknown'; }
function localFallbackModel(id) {
    return localFallbackState.inventory.filter(function(model) { return model.id === id; })[0];
}
function localFallbackKnown(model) {
    return !!model && Number.isSafeInteger(model.weightBytes) && model.weightBytes > 0 && Number.isSafeInteger(model.contextTokens) && model.contextTokens > 0;
}
function localFallbackAdmission(id) {
    var model = localFallbackModel(id);
    if (!localFallbackKnown(model)) return 'Not listed by the server with a known size and context; it will be ignored when the server does not offer it.';
    return 'Server size ' + localFallbackGiB(model.weightBytes) + ' · context ' + model.contextTokens + ' tokens · memory available now ' + localFallbackGiB(localFallbackState.memory) + ' · reserve ' + localFallbackGiB(localFallbackState.reserve);
}
function localTuningStored(data) {
    if (!data.tuning) return '';
    var arr = [];
    localFallbackFields.forEach(function(field) {
        arr.push(data.tuning.value[field]);
    });
    return JSON.stringify(arr);
}
function controlsLocalTuning() {
    var dis = localSectionDisabled('tuning');
    localFallbackFields.forEach(function(field) {
        document.getElementById('local-tuning-' + field).disabled = dis;
    });
    document.getElementById('local-tuning-save').disabled = dis;
}
var localKeepLoadedDraft = {omlx:Object.create(null),ollama:Object.create(null)};
var localKeepLoadedStoredSet = [];
function localKeepLoadedStoredList(data) {
    if (!data || !data.keepLoaded) return [];
    var result = [];
    function addEntries(backend, map) {
        if (!map) return;
        Object.keys(map).forEach(function(id) { if (map[id].keepLoaded) result.push(backend + ' ' + id); });
    }
    addEntries('omlx', data.keepLoaded.value);
    addEntries('ollama', data.keepLoaded.ollama);
    return result.sort();
}
function localKeepLoadedStored(data) {
    return JSON.stringify(localKeepLoadedStoredList(data));
}
function controlsLocalKeepLoaded() {
    var boxes = document.querySelectorAll('#local-keep-loaded-form input[type=checkbox]');
    Array.prototype.forEach.call(boxes, function(box) {
        box.disabled = localSectionDisabled('keepLoaded') || box.hasAttribute('data-unavailable');
    });
    document.getElementById('local-keep-loaded-save').disabled = localSectionDisabled('keepLoaded') || boxes.length === 0;
}
function localFallbackStored(data) {
    var fb = data.fallbacks || {};
    return JSON.stringify([fb.value && fb.value.coder || [], fb.value && fb.value.reviewer || []]);
}
function renderLocalFallbackSection(data, held) {
    var state = localFallbackState;
    var fb = data.fallbacks || {};
    var tuning = data.tuning || {};
    var discovered = data.discovered || {};
    state.primaries = fb.primaries || [];
    state.limit = fb.limit || 0;
    state.inventory = discovered.omlx || [];
    state.memory = data.availableMemoryBytes;
    state.reserve = (tuning.value && tuning.value.reserveBytes) || 0;
    state.invalid = !!fb.invalid;
    if (!held) {
        var stored = fb.value || {};
        state.lists.coder = (stored.coder || []).slice();
        state.lists.reviewer = (stored.reviewer || []).slice();
    }
    var assignments = data.assignments || {}, preferred = (data.preference && data.preference.envOverride) || (data.settings && data.settings.backend);
    function elsewhereFor(role) {
        var assignment = assignments[role];
        if (assignment && assignment.runtime !== 'auto') return assignment.runtime !== 'omlx';
        return preferred === 'ollama';
    }
    state.elsewhere = {coder:elsewhereFor('coder'),reviewer:elsewhereFor('reviewer')};
    renderLocalFallbacks();
}
function controlsLocalFallbacks() {
    var off = localSectionDisabled('fallbacks');
    var buttons = document.querySelectorAll('#local-fallback-form ol button');
    for (var i = 0; i < buttons.length; i++) {
        buttons[i].disabled = off || buttons[i].hasAttribute('data-boundary');
    }
    ['coder','reviewer'].forEach(function(role) {
        var select = document.getElementById('local-fallback-' + role + '-add');
        var addBtn = document.getElementById('local-fallback-' + role + '-add-button');
        var unavailable = select.hasAttribute('data-unavailable');
        select.disabled = off || unavailable;
        addBtn.disabled = off || unavailable;
    });
    document.getElementById('local-fallback-save').disabled = off;
}
var localClassifierDraft = '';
var localOllamaClassifierDraft = '';
function localSameOllamaModel(a, b) {
    if (a === b) return true;
    if (a.slice(-(b.length + 1)) === '/' + b) return true;
    if (b.slice(-(a.length + 1)) === '/' + a) return true;
    return false;
}
function localClassifierStored(data) {
    return data.classifier ? data.classifier.saved || '' : '';
}
function localOllamaClassifierStored(data) {
    return data.ollamaClassifier ? data.ollamaClassifier.saved || '' : '';
}
function fillLocalClassifierSelect(select, ids, shown, missingLabel) {
    select.textContent = '';
    var blank = document.createElement('option');
    blank.value = '';
    blank.textContent = localFallbackCopy.classifierNone;
    select.appendChild(blank);
    ids.forEach(function(id) {
        var option = document.createElement('option');
        option.value = id;
        option.textContent = id;
        select.appendChild(option);
    });
    if (shown && ids.indexOf(shown) < 0) {
        var other = document.createElement('option');
        other.value = shown;
        other.textContent = shown + missingLabel;
        select.appendChild(other);
    }
    select.value = shown;
}
function controlsLocalClassifier() {
    var select = document.getElementById('local-classifier-select');
    var disabled = localSectionDisabled('classifier') || select.hasAttribute('data-locked');
    select.disabled = disabled;
    document.getElementById('local-classifier-save').disabled = disabled;
}
function controlsLocalOllamaClassifier() {
    var select = document.getElementById('local-ollama-classifier-select');
    var disabled = localSectionDisabled('ollamaClassifier');
    select.disabled = disabled;
    document.getElementById('local-ollama-classifier-save').disabled = disabled;
}
function renderLocalFallbacks() {
    var state = localFallbackState;
    ['coder','reviewer'].forEach(function(role) {
        var list = document.getElementById('local-fallback-' + role + '-list'), items = state.lists[role];
        list.textContent = '';
        items.forEach(function(id, index) {
            var item = document.createElement('li'), name = document.createElement('div'), detail = document.createElement('div'), actions = document.createElement('div');
            name.textContent = id; name.style.overflowWrap = 'anywhere';
            detail.className = 'setting-desc'; detail.style.margin = '0'; detail.textContent = localFallbackAdmission(id);
            if (id === state.primaries[role]) detail.textContent += ' ' + localFallbackCopy.draftedPrimary;
            actions.className = 'skill-actions';
            [['Move up', -1], ['Move down', 1], ['Remove', 0]].forEach(function(spec) {
                var button = document.createElement('button');
                button.type = 'button'; button.className = 'skill-upload-btn'; button.textContent = spec[0];
                button.setAttribute('aria-label', spec[0] + ' ' + id);
                if ((spec[1] === -1 && index === 0) || (spec[1] === 1 && index === items.length - 1)) {
                    button.setAttribute('data-boundary', '');
                }
                button.onclick = function() { moveLocalFallback(role, index, spec[1]); };
                actions.appendChild(button);
            });
            item.appendChild(name); item.appendChild(detail); item.appendChild(actions); list.appendChild(item);
        });
        var select = document.getElementById('local-fallback-' + role + '-add'), choices = state.inventory.filter(function(model) {
            return localFallbackKnown(model) && model.id !== state.primaries[role] && items.indexOf(model.id) < 0;
        });
        var prevValue = select.value;
        select.textContent = '';
        var blank = document.createElement('option'); blank.value = ''; blank.textContent = 'Choose a model'; select.appendChild(blank);
        choices.forEach(function(model) { var option = document.createElement('option'); option.value = model.id; option.textContent = model.id; select.appendChild(option); });
        if (prevValue && select.querySelector('option[value="' + prevValue + '"]')) select.value = prevValue;
        var full = items.length >= state.limit || !choices.length;
        if (full) select.setAttribute('data-unavailable', '');
        else select.removeAttribute('data-unavailable');
        var notes = [];
        if (!items.length && !state.invalid) notes.push(localFallbackCopy.empty);
        if (items.length > state.limit) notes.push(localFallbackCopy.overLimit);
        if (items.length === state.limit && state.limit > 0) notes.push(localFallbackCopy.limit);
        if (items.length < state.limit && !choices.length) notes.push(localFallbackCopy.none);
        if (state.elsewhere[role]) notes.push(localFallbackCopy.elsewhere);
        notes.push(localFallbackCopy.primarySkipped);
        document.getElementById('local-fallback-' + role + '-detail').textContent = notes.join(' ');
    });
}
function addLocalFallback(role) {
    if (localSectionDisabled('fallbacks')) return;
    var select = document.getElementById('local-fallback-' + role + '-add');
    if (!select.value || localFallbackState.lists[role].length >= localFallbackState.limit) return;
    localFallbackState.lists[role].push(select.value);
    localSectionHold('fallbacks');
    renderLocalFallbacks();
    localSectionRefresh('fallbacks');
}
function moveLocalFallback(role, index, delta) {
    if (localSectionDisabled('fallbacks')) return;
    var list = localFallbackState.lists[role];
    if (delta === 0) list.splice(index, 1);
    else { var other = index + delta; if (other < 0 || other >= list.length) return; var held = list[index]; list[index] = list[other]; list[other] = held; }
    localSectionHold('fallbacks');
    renderLocalFallbacks();
    localSectionRefresh('fallbacks');
}
function saveLocalFallbacks(event) {
    event.preventDefault();
    var value = {omlx:{coder:localFallbackState.lists.coder.slice(),reviewer:localFallbackState.lists.reviewer.slice()}};
    var expected = JSON.stringify([localFallbackState.lists.coder, localFallbackState.lists.reviewer]);
    return localSectionSave('fallbacks', value, expected);
}
function localKeepLoadedModels(data) {
    var ids = [], seen = Object.create(null);
    function add(id) { if (id && !seen[id]) { seen[id] = true; ids.push(id); } }
    ((data.discovered && data.discovered.omlx) || []).forEach(function(model) { add(model.id); });
    var fallbacks = data.fallbacks || {value:{},primaries:{}};
    add(fallbacks.primaries && fallbacks.primaries.coder); add(fallbacks.primaries && fallbacks.primaries.reviewer);
    ['coder','reviewer'].forEach(function(role) { ((fallbacks.value || {})[role] || []).forEach(add); });
    add(data.classifier && (data.classifier.effective || data.classifier.saved));
    Object.keys((data.keepLoaded && data.keepLoaded.value) || {}).forEach(add);
    Object.keys(localKeepLoadedDraft.omlx).forEach(add);
    return ids;
}
function localKeepLoadedOllamaModels(data) {
    var ids = [], seen = Object.create(null);
    function add(id) { if (id && !seen[id]) { seen[id] = true; ids.push(id); } }
    ((data.discovered && data.discovered.ollama) || []).forEach(function(model) { add(model.id); });
    add(data.ollamaClassifier && data.ollamaClassifier.saved);
    Object.keys((data.keepLoaded && data.keepLoaded.ollama) || {}).forEach(add);
    Object.keys(localKeepLoadedDraft.ollama).forEach(add);
    return ids;
}
function renderKeepLoadedList(listId, backend, ids, kept, listed, serverAnswered, offset) {
    var list = document.getElementById(listId);
    list.textContent = '';
    var drafted = localKeepLoadedDraft[backend];
    ids.forEach(function(id, index) {
        var label = document.createElement('label'), box = document.createElement('input'), text = document.createElement('span');
        var isKept = Object.prototype.hasOwnProperty.call(kept, id) && kept[id].keepLoaded;
        var unlisted = serverAnswered && !listed[id];
        label.style.display = 'flex'; label.style.gap = '8px'; label.style.alignItems = 'center'; label.className = 'setting-label';
        box.type = 'checkbox'; box.id = 'local-keep-loaded-' + (offset + index); box.setAttribute('data-model', id); box.setAttribute('data-backend', backend);
        box.checked = Object.prototype.hasOwnProperty.call(drafted, id) ? drafted[id] : isKept;
        if (unlisted && !isKept && !box.checked) {
            box.setAttribute('data-unavailable', '');
        }
        if (isKept) {
            box.setAttribute('data-kept', '');
        }
        text.textContent = id + ' \u2014 Keep loaded' + (unlisted ? ' (not ' + (backend === 'ollama' ? 'installed' : 'listed by the server') + ((isKept || box.checked) ? '; untick to release' : '; cannot be kept loaded') + ')' : '');
        text.style.overflowWrap = 'anywhere';
        box.onchange = function() { drafted[id] = box.checked; };
        label.appendChild(box); label.appendChild(text); list.appendChild(label);
    });
}
function renderLocalKeepLoaded(data, held) {
    if (!held) {
        localKeepLoadedDraft = {omlx:Object.create(null),ollama:Object.create(null)};
    }
    localKeepLoadedStoredSet = localKeepLoadedStoredList(data);
    var keep = data.keepLoaded || {value:{},ollama:{}}, ids = localKeepLoadedModels(data), ollamaIds = localKeepLoadedOllamaModels(data);
    var listed = Object.create(null), ollamaListed = Object.create(null);
    ((data.discovered && data.discovered.omlx) || []).forEach(function(model) { listed[model.id] = true; });
    ((data.discovered && data.discovered.ollama) || []).forEach(function(model) { ollamaListed[model.id] = true; });
    renderKeepLoadedList('local-keep-loaded-list', 'omlx', ids, keep.value || {}, listed, !(data.discoveryErrors && data.discoveryErrors.omlx), 0);
    renderKeepLoadedList('local-keep-loaded-ollama-list', 'ollama', ollamaIds, keep.ollama || {}, ollamaListed, !(data.discoveryErrors && data.discoveryErrors.ollama), ids.length);
}
function saveLocalKeepLoaded(event) {
    event.preventDefault();
    var models = {omlx:Object.create(null),ollama:Object.create(null)};
    var added = Object.create(null);
    var removed = Object.create(null);
    Array.prototype.forEach.call(document.querySelectorAll('#local-keep-loaded-form input[type=checkbox]'), function(box) {
        var backend = box.getAttribute('data-backend') || 'omlx';
        var id = box.getAttribute('data-model');
        if (box.checked) {
            models[backend][id] = {keepLoaded:true};
            added[backend + ' ' + id] = true;
        } else if (box.hasAttribute('data-kept')) {
            models[backend][id] = {keepLoaded:false};
            removed[backend + ' ' + id] = true;
        }
    });
    var expectedSet = localKeepLoadedStoredSet.slice();
    Object.keys(added).forEach(function(key) {
        if (!removed[key] && expectedSet.indexOf(key) === -1) expectedSet.push(key);
    });
    expectedSet = expectedSet.filter(function(key) { return !removed[key]; });
    expectedSet.sort();
    var expected = JSON.stringify(expectedSet);
    return localSectionSave('keepLoaded', models, expected);
}
function renderLocalTuning(data, held) {
    var tuning = data.tuning || {value:{},bounds:{}}, giB = Math.pow(1024, 3);
    localFallbackFields.forEach(function(field) {
        var input = document.getElementById('local-tuning-' + field), bounds = tuning.bounds[field] || {};
        if (!held) {
            var shown = field === 'reserveBytes' ? tuning.value[field] / giB : tuning.value[field];
            input.value = String(shown);
        }
        input.min = String(field === 'reserveBytes' ? bounds.min / giB : bounds.min);
        input.max = String(field === 'reserveBytes' ? bounds.max / giB : bounds.max);
        document.getElementById('local-tuning-' + field + '-help').title = 'Allowed ' + input.min + ' to ' + input.max;
    });
}
function saveLocalTuning(event) {
    event.preventDefault();
    var value = {}, giB = Math.pow(1024, 3), empty = false;
    localFallbackFields.forEach(function(field) {
        var raw = String(document.getElementById('local-tuning-' + field).value).trim();
        if (raw === '') { empty = true; return; }
        var num = Number(raw);
        value[field] = field === 'reserveBytes' ? Math.round(num * giB) : num;
    });
    if (empty) {
        localSectionRefuse('tuning', localFallbackCopy.tuningEmpty);
        return Promise.resolve();
    }
    var expected = JSON.stringify(localFallbackFields.map(function(field) {
        return value[field];
    }));
    return localSectionSave('tuning', value, expected);
}
function showLocalClassifierNote(classifier, chosen, unknown) {
    var detail = document.getElementById('local-classifier-detail');
    if (classifier.locked === 'environment') detail.textContent = localFallbackCopy.classifierEnvironment;
    else if (classifier.locked === 'policy') detail.textContent = localFallbackCopy.classifierPolicy;
    else if (unknown && !(classifier.registered || []).length) detail.textContent = localFallbackCopy.classifierServerDown;
    else if (chosen && !unknown && (classifier.registered || []).indexOf(chosen) < 0) {
        detail.textContent = chosen === classifier.saved ? localFallbackCopy.classifierUnavailable : localFallbackCopy.classifierDraftUnavailable;
    }
    else if (chosen && (classifier.qualified || []).indexOf(chosen) < 0) detail.textContent = localFallbackCopy.classifierUnqualified;
    else detail.textContent = '';
}
function renderLocalClassifier(data, held) {
    var classifier = data.classifier || {registered:[],qualified:[],saved:null,locked:null};
    if (!held) localClassifierDraft = classifier.invalid ? '' : classifier.saved || '';
    var shown = classifier.locked ? classifier.effective || '' : localClassifierDraft;
    var unknown = !!(data.discoveryErrors && data.discoveryErrors.omlx);
    var missingLabel = unknown ? ' (availability unknown)' : ' (not listed by the server)';
    var select = document.getElementById('local-classifier-select');
    fillLocalClassifierSelect(select, classifier.registered || [], shown, missingLabel);
    if (classifier.locked) select.setAttribute('data-locked', '');
    else select.removeAttribute('data-locked');
    showLocalClassifierNote(classifier, shown, unknown);
    select.onchange = function() {
        localClassifierDraft = select.value;
        showLocalClassifierNote(classifier, select.value, unknown);
    };
}
function saveLocalClassifier(event) {
    event.preventDefault();
    var value = document.getElementById('local-classifier-select').value;
    if (!value) { localSectionRefuse('classifier', localFallbackCopy.classifierIntro); return Promise.resolve(); }
    return localSectionSave('classifier', value, value);
}
function showOllamaClassifierNote(classifier, chosen, unknown) {
    var detail = document.getElementById('local-ollama-classifier-detail');
    if (chosen && !unknown && !(classifier.registered || []).some(function(id) { return localSameOllamaModel(id, chosen); })) {
        detail.textContent = chosen === classifier.saved ? localFallbackCopy.ollamaClassifierUnavailable : localFallbackCopy.ollamaClassifierDraftUnavailable;
    }
    else if (chosen && !(classifier.qualified || []).some(function(tag) { return localSameOllamaModel(chosen, tag); })) detail.textContent = localFallbackCopy.classifierUnqualified;
    else if (!chosen && !unknown && (classifier.registered || []).length && (classifier.qualified || []).length
        && !classifier.registered.some(function(id) { return classifier.qualified.some(function(tag) { return localSameOllamaModel(id, tag); }); })) detail.textContent = localFallbackCopy.ollamaClassifierNone + classifier.install;
    else detail.textContent = '';
}
function renderLocalOllamaClassifier(data, held) {
    var classifier = data.ollamaClassifier || {registered:[],qualified:[],saved:null};
    if (!held) localOllamaClassifierDraft = classifier.invalid ? '' : classifier.saved || '';
    var shown = localOllamaClassifierDraft;
    var unknown = !!(data.discoveryErrors && data.discoveryErrors.ollama);
    var installed = (classifier.registered || []).some(function(id) { return localSameOllamaModel(id, shown); });
    var missingLabel = installed ? '' : unknown ? ' (availability unknown)' : ' (not installed)';
    var select = document.getElementById('local-ollama-classifier-select');
    fillLocalClassifierSelect(select, classifier.registered || [], shown, missingLabel);
    showOllamaClassifierNote(classifier, shown, unknown);
    select.onchange = function() {
        localOllamaClassifierDraft = select.value;
        showOllamaClassifierNote(classifier, select.value, unknown);
    };
}
function saveLocalOllamaClassifier(event) {
    event.preventDefault();
    var value = document.getElementById('local-ollama-classifier-select').value;
    if (!value) { localSectionRefuse('ollamaClassifier', localFallbackCopy.ollamaClassifierIntro); return Promise.resolve(); }
    return localSectionSave('ollamaClassifier', value, value);
}
function localCoderThinkingStored(data) {
    if (!data || !data.thinking || !data.thinking.value || !data.thinking.value.coder) {
        return 'auto';
    }
    return data.thinking.value.coder;
}
function renderLocalCoderThinking(data, held) {
    var sel = document.getElementById('local-coder-thinking-select');
    if (!held) {
        sel.value = localCoderThinkingStored(data);
    }
}
function controlsLocalCoderThinking() {
    var sel = document.getElementById('local-coder-thinking-select');
    var btn = document.getElementById('local-coder-thinking-save');
    var off = localSectionDisabled('thinking');
    sel.disabled = off;
    btn.disabled = off;
}
function saveLocalCoderThinking(event) {
    event.preventDefault();
    var sel = document.getElementById('local-coder-thinking-select');
    var value = sel.value;
    return localSectionSave('thinking', {coder: value}, value);
}
function localDefineSections() {
  function bad(record) {
    return !!(record && record.invalid);
  }

  localSectionDefine('models', {
    form: 'local-coding-form',
    status: 'local-coding-save-status',
    path: '/model-preferences',
    field: 'settings',
    invalid: function (data) { return false; },
    stored: localModelsStored,
    note: function () { return ''; },
    render: renderLocalCodingModels,
    controls: controlsLocalCodingModels
  });

  localSectionDefine('roles', {
    form: 'execution-role-form',
    status: 'execution-role-status',
    path: '/role-preferences',
    field: 'assignments',
    invalid: function (data) { return false; },
    stored: localRolesStored,
    note: function () { return ''; },
    render: renderExecutionRoles,
    controls: controlsExecutionRoles
  });

  localSectionDefine('fallbacks', {
    form: 'local-fallback-form',
    status: 'local-fallback-status',
    path: '/fallback-preferences',
    field: 'fallbacks',
    invalid: function (data) { return bad(data.fallbacks); },
    stored: localFallbackStored,
    note: function (data) {
      if (bad(data.fallbacks)) { return localFallbackCopy.invalid; }
      return '';
    },
    render: renderLocalFallbackSection,
    controls: controlsLocalFallbacks
  });

  localSectionDefine('keepLoaded', {
    form: 'local-keep-loaded-form',
    status: 'local-keep-loaded-status',
    path: '/keep-loaded-preferences',
    field: 'keepLoaded',
    invalid: function (data) { return bad(data.keepLoaded); },
    stored: localKeepLoadedStored,
    note: function (data) {
      if (bad(data.keepLoaded)) { return localFallbackCopy.keepLoadedInvalid; }
      if (localKeepLoadedModels(data).length + localKeepLoadedOllamaModels(data).length === 0) {
        return localFallbackCopy.keepLoadedEmpty;
      }
      return '';
    },
    render: renderLocalKeepLoaded,
    controls: controlsLocalKeepLoaded
  });

  localSectionDefine('tuning', {
    form: 'local-tuning-form',
    status: 'local-tuning-status',
    path: '/tuning-preferences',
    field: 'tuning',
    invalid: function (data) { return bad(data.tuning); },
    stored: localTuningStored,
    note: function (data) {
      if (bad(data.tuning)) { return localFallbackCopy.tuningInvalid; }
      return '';
    },
    render: renderLocalTuning,
    controls: controlsLocalTuning
  });

  localSectionDefine('classifier', {
    form: 'local-classifier-form',
    status: 'local-classifier-status',
    path: '/classifier-preference',
    field: 'model',
    invalid: function (data) { return bad(data.classifier); },
    stored: localClassifierStored,
    note: function (data) {
      if (bad(data.classifier)) { return localFallbackCopy.classifierInvalid; }
      return '';
    },
    render: renderLocalClassifier,
    controls: controlsLocalClassifier
  });

  localSectionDefine('ollamaClassifier', {
    form: 'local-ollama-classifier-form',
    status: 'local-ollama-classifier-status',
    path: '/ollama-classifier-preference',
    field: 'model',
    invalid: function (data) { return bad(data.ollamaClassifier); },
    stored: localOllamaClassifierStored,
    note: function (data) {
      if (bad(data.ollamaClassifier)) { return localFallbackCopy.classifierInvalid; }
      return '';
    },
    render: renderLocalOllamaClassifier,
    controls: controlsLocalOllamaClassifier
  });

  localSectionDefine('thinking', {
    form: 'local-coder-thinking-form',
    status: 'local-coder-thinking-status',
    path: '/thinking-preferences',
    field: 'thinking',
    invalid: function (data) { return bad(data.thinking); },
    stored: localCoderThinkingStored,
    note: function (data) {
      if (bad(data.thinking)) { return localFallbackCopy.thinkingInvalid; }
      return '';
    },
    render: renderLocalCoderThinking,
    controls: controlsLocalCoderThinking
  });
}
`;
}
