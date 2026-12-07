import { LOCAL_CODING_TUNING_FIELDS } from "../utils/localCodingTuning.js";

/** Dashboard texts. Kept in one object so the page and its tests read the same words. */
export const LOCAL_FALLBACK_COPY = Object.freeze({
    intro: "If a saved oMLX role model cannot start, Prism tries these models in order. Only a refusal before any generation has started moves on: the model is not offered by the server, its context is too small, memory is short after idle models are reclaimed, or the server did not admit the request. A task that names its own model never falls back, and nothing is replaced once generation has started.",
    admission: "The numbers are what the server reports and the memory available now. They are the inputs to admission, not a promise that a model will fit.",
    empty: "No fallback models saved. A saved model that cannot start is refused.",
    limit: "The list is at its limit. Raise the limit under Tuning to add more.",
    none: "No other model with a known size and context is available.",
    saving: "Saving…",
    saved: "Saved. No models were loaded.",
    invalid: "The stored fallback list could not be read. It is ignored until you save a new one.",
    keepLoadedIntro: "After a request, Prism unloads each model that request served, whatever its role: the saved coder or reviewer, a fallback, or the safety model that read the request. This applies to oMLX and to Ollama alike, so an Ollama model is loaded again from disk for the next request unless you tick Keep loaded for it. Tick Keep loaded to leave a model in memory instead. A model the server has pinned is never unloaded, and a model that another request is using is left as it is. The result of the request does not change either way.",
    keepLoadedEmpty: "No models to choose from. Models the server lists, and the ones saved above, appear here.",
    keepLoadedInvalid: "The stored keep-loaded choices could not be read, so no model is kept loaded: every model is unloaded after each request until you save new choices.",
    tuningIntro: "Tuning values apply to new requests without a restart. Each has a bound that is checked when saving and again when read. The memory reserve can be raised but never below its floor.",
    tuningInvalid: "The stored tuning values could not be read. Defaults apply until you save.",
    classifierIntro: "The safety model reads every oMLX coding and review request before any model writes. Choose one of the models your oMLX server lists (the same list the roles and fallbacks use). When none is chosen, Prism picks one once only if the server lists a model that the installer's data qualifies as a safety classifier (never by size or name). Without a choice, oMLX coding and review are refused.",
    classifierUnqualified: "This model is not qualified as a safety classifier. Small or general models can miss crisis requests or block too much. You can still use it: every result then says classifier_qualified=false.",
    ollamaClassifierIntro: "The safety model reads every Ollama coding request before any model writes. Choose one of the models Ollama lists as installed. When none is chosen, the installed shipped classifier is used, as before.",
    ollamaClassifierUnavailable: "The saved Ollama safety model is not installed now. It is not replaced: the request proceeds as it does when that model is missing.",
    classifierServerDown: "The oMLX server did not answer, so its models cannot be listed. Start it (prism local start), then reload this page to choose a safety model.",
    classifierUnavailable: "The saved safety model is not listed by the server now. It is not replaced: oMLX coding and review are refused until it is listed again or you choose another model.",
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
          <div class="skill-actions" style="flex-wrap:wrap"><select class="setting-select" id="local-fallback-${role}-add" style="flex:1;min-width:0" disabled></select><button class="skill-upload-btn" id="local-fallback-${role}-add-button" type="button" onclick="addLocalFallback('${role}')" disabled>Add</button></div>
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
      </form></section>`;
}

/** ES5 to match the dashboard's inline-script compatibility contract. */
export function localCodingFallbackScript(): string {
    return `
var localFallbackCopy = ${JSON.stringify(LOCAL_FALLBACK_COPY)};
var localFallbackFields = ${JSON.stringify(LOCAL_CODING_TUNING_FIELDS)};
var localFallbackState = {lists:{coder:[],reviewer:[]},primaries:{},limit:0,inventory:[],memory:null,reserve:0,canManage:false,tuning:null,classifier:null};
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
function renderLocalFallbacks() {
    var state = localFallbackState;
    ['coder','reviewer'].forEach(function(role) {
        var list = document.getElementById('local-fallback-' + role + '-list'), items = state.lists[role];
        list.textContent = '';
        items.forEach(function(id, index) {
            var item = document.createElement('li'), name = document.createElement('div'), detail = document.createElement('div'), actions = document.createElement('div');
            name.textContent = id; name.style.overflowWrap = 'anywhere';
            detail.className = 'setting-desc'; detail.style.margin = '0'; detail.textContent = localFallbackAdmission(id);
            actions.className = 'skill-actions';
            [['Move up', -1], ['Move down', 1], ['Remove', 0]].forEach(function(spec) {
                var button = document.createElement('button');
                button.type = 'button'; button.className = 'skill-upload-btn'; button.textContent = spec[0];
                button.setAttribute('aria-label', spec[0] + ' ' + id);
                button.disabled = !state.canManage || (spec[1] === -1 && index === 0) || (spec[1] === 1 && index === items.length - 1);
                button.onclick = function() { moveLocalFallback(role, index, spec[1]); };
                actions.appendChild(button);
            });
            item.appendChild(name); item.appendChild(detail); item.appendChild(actions); list.appendChild(item);
        });
        var select = document.getElementById('local-fallback-' + role + '-add'), choices = state.inventory.filter(function(model) {
            return localFallbackKnown(model) && model.id !== state.primaries[role] && items.indexOf(model.id) < 0;
        });
        select.textContent = '';
        var blank = document.createElement('option'); blank.value = ''; blank.textContent = 'Choose a model'; select.appendChild(blank);
        choices.forEach(function(model) { var option = document.createElement('option'); option.value = model.id; option.textContent = model.id; select.appendChild(option); });
        var full = items.length >= state.limit;
        select.disabled = !state.canManage || full || !choices.length;
        document.getElementById('local-fallback-' + role + '-add-button').disabled = select.disabled;
        document.getElementById('local-fallback-' + role + '-detail').textContent = !items.length && !state.invalid ? localFallbackCopy.empty
            : full ? localFallbackCopy.limit : !choices.length ? localFallbackCopy.none : '';
    });
    document.getElementById('local-fallback-save').disabled = !state.canManage;
    document.getElementById('local-fallback-status').textContent = state.invalid ? localFallbackCopy.invalid : '';
}
function addLocalFallback(role) {
    var select = document.getElementById('local-fallback-' + role + '-add');
    if (!select.value || localFallbackState.lists[role].length >= localFallbackState.limit) return;
    localFallbackState.lists[role].push(select.value);
    renderLocalFallbacks();
}
function moveLocalFallback(role, index, delta) {
    var list = localFallbackState.lists[role];
    if (delta === 0) list.splice(index, 1);
    else { var other = index + delta; if (other < 0 || other >= list.length) return; var held = list[index]; list[index] = list[other]; list[other] = held; }
    renderLocalFallbacks();
}
function saveLocalFallbacks(event) {
    event.preventDefault();
    var body = {fallbacks:{omlx:{coder:localFallbackState.lists.coder.slice(),reviewer:localFallbackState.lists.reviewer.slice()}},revision:localCodingRevision};
    document.getElementById('local-fallback-save').disabled = true;
    document.getElementById('local-fallback-status').textContent = localFallbackCopy.saving;
    return localCodingRequest('/fallback-preferences', body).then(function() {
        return loadLocalCoding(true);
    }).then(function() { document.getElementById('local-fallback-status').textContent = localFallbackCopy.saved; })
    .catch(function(error) { document.getElementById('local-fallback-status').textContent = error.message; document.getElementById('local-fallback-save').disabled = false; });
}
function localKeepLoadedModels(data) {
    var ids = [], seen = {};
    function add(id) { if (id && !seen[id]) { seen[id] = true; ids.push(id); } }
    ((data.discovered && data.discovered.omlx) || []).forEach(function(model) { add(model.id); });
    var fallbacks = data.fallbacks || {value:{},primaries:{}};
    add(fallbacks.primaries && fallbacks.primaries.coder); add(fallbacks.primaries && fallbacks.primaries.reviewer);
    ['coder','reviewer'].forEach(function(role) { ((fallbacks.value || {})[role] || []).forEach(add); });
    add(data.classifier && (data.classifier.effective || data.classifier.saved));
    Object.keys((data.keepLoaded && data.keepLoaded.value) || {}).forEach(add);
    return ids;
}
function localKeepLoadedOllamaModels(data) {
    var ids = [], seen = {};
    function add(id) { if (id && !seen[id]) { seen[id] = true; ids.push(id); } }
    ((data.discovered && data.discovered.ollama) || []).forEach(function(model) { add(model.id); });
    add(data.ollamaClassifier && data.ollamaClassifier.saved);
    Object.keys((data.keepLoaded && data.keepLoaded.ollama) || {}).forEach(add);
    return ids;
}
function renderKeepLoadedList(listId, backend, ids, kept, listed, serverAnswered, canManage, offset) {
    var list = document.getElementById(listId);
    list.textContent = '';
    ids.forEach(function(id, index) {
        var label = document.createElement('label'), box = document.createElement('input'), text = document.createElement('span');
        var isKept = !!(kept[id] && kept[id].keepLoaded), unlisted = serverAnswered && !listed[id];
        label.style.display = 'flex'; label.style.gap = '8px'; label.style.alignItems = 'center'; label.className = 'setting-label';
        box.type = 'checkbox'; box.id = 'local-keep-loaded-' + (offset + index); box.setAttribute('data-model', id); box.setAttribute('data-backend', backend);
        box.checked = isKept;
        // A model that is not listed cannot be newly kept loaded (the save refuses it); one already kept can still be released.
        box.disabled = !canManage || (unlisted && !isKept);
        text.textContent = id + ' \u2014 Keep loaded' + (unlisted ? ' (not ' + (backend === 'ollama' ? 'installed' : 'listed by the server') + (isKept ? '; untick to release' : '; cannot be kept loaded') + ')' : '');
        text.style.overflowWrap = 'anywhere';
        label.appendChild(box); label.appendChild(text); list.appendChild(label);
    });
}
function renderLocalKeepLoaded(data) {
    var keep = data.keepLoaded || {value:{},ollama:{}}, ids = localKeepLoadedModels(data), ollamaIds = localKeepLoadedOllamaModels(data);
    var listed = {}, ollamaListed = {};
    ((data.discovered && data.discovered.omlx) || []).forEach(function(model) { listed[model.id] = true; });
    ((data.discovered && data.discovered.ollama) || []).forEach(function(model) { ollamaListed[model.id] = true; });
    renderKeepLoadedList('local-keep-loaded-list', 'omlx', ids, keep.value || {}, listed, !(data.discoveryErrors && data.discoveryErrors.omlx), !!data.canManage, 0);
    renderKeepLoadedList('local-keep-loaded-ollama-list', 'ollama', ollamaIds, keep.ollama || {}, ollamaListed, !(data.discoveryErrors && data.discoveryErrors.ollama), !!data.canManage, ids.length);
    document.getElementById('local-keep-loaded-save').disabled = !data.canManage || !(ids.length + ollamaIds.length);
    document.getElementById('local-keep-loaded-status').textContent = keep.invalid ? localFallbackCopy.keepLoadedInvalid
        : !(ids.length + ollamaIds.length) ? localFallbackCopy.keepLoadedEmpty : '';
}
function saveLocalKeepLoaded(event) {
    event.preventDefault();
    var models = {omlx:{},ollama:{}};
    Array.prototype.forEach.call(document.querySelectorAll('#local-keep-loaded-form input[type=checkbox]'), function(box) {
        if (box.disabled && !box.checked) return;
        models[box.getAttribute('data-backend') || 'omlx'][box.getAttribute('data-model')] = {keepLoaded:box.checked};
    });
    document.getElementById('local-keep-loaded-save').disabled = true;
    document.getElementById('local-keep-loaded-status').textContent = localFallbackCopy.saving;
    return localCodingRequest('/keep-loaded-preferences', {keepLoaded:models,revision:localCodingRevision}).then(function() {
        return loadLocalCoding(true);
    }).then(function() { document.getElementById('local-keep-loaded-status').textContent = localFallbackCopy.saved; })
    .catch(function(error) { document.getElementById('local-keep-loaded-status').textContent = error.message; document.getElementById('local-keep-loaded-save').disabled = false; });
}
function renderLocalTuning(data) {
    var tuning = data.tuning || {value:{},bounds:{}}, giB = Math.pow(1024, 3);
    localFallbackFields.forEach(function(field) {
        var input = document.getElementById('local-tuning-' + field), bounds = tuning.bounds[field] || {};
        var shown = field === 'reserveBytes' ? tuning.value[field] / giB : tuning.value[field];
        input.value = String(shown);
        input.min = String(field === 'reserveBytes' ? bounds.min / giB : bounds.min);
        input.max = String(field === 'reserveBytes' ? bounds.max / giB : bounds.max);
        input.disabled = !data.canManage;
        document.getElementById('local-tuning-' + field + '-help').title = 'Allowed ' + input.min + ' to ' + input.max;
    });
    document.getElementById('local-tuning-save').disabled = !data.canManage;
    document.getElementById('local-tuning-status').textContent = tuning.invalid ? localFallbackCopy.tuningInvalid : '';
}
function saveLocalTuning(event) {
    event.preventDefault();
    var value = {}, giB = Math.pow(1024, 3);
    localFallbackFields.forEach(function(field) {
        var raw = Number(document.getElementById('local-tuning-' + field).value);
        value[field] = field === 'reserveBytes' ? Math.round(raw * giB) : raw;
    });
    document.getElementById('local-tuning-save').disabled = true;
    document.getElementById('local-tuning-status').textContent = localFallbackCopy.saving;
    return localCodingRequest('/tuning-preferences', {tuning:value,revision:localCodingRevision}).then(function() {
        return loadLocalCoding(true);
    }).then(function() { document.getElementById('local-tuning-status').textContent = localFallbackCopy.saved; })
    .catch(function(error) { document.getElementById('local-tuning-status').textContent = error.message; document.getElementById('local-tuning-save').disabled = false; });
}
function showLocalClassifierNote(classifier, chosen) {
    var detail = document.getElementById('local-classifier-detail');
    if (classifier.locked === 'environment') detail.textContent = localFallbackCopy.classifierEnvironment;
    else if (classifier.locked === 'policy') detail.textContent = localFallbackCopy.classifierPolicy;
    else if (chosen && (classifier.registered || []).indexOf(chosen) < 0 && classifier.unavailable) detail.textContent = localFallbackCopy.classifierUnavailable;
    else if (chosen && (classifier.qualified || []).indexOf(chosen) < 0) detail.textContent = localFallbackCopy.classifierUnqualified;
    else detail.textContent = '';
}
function renderLocalClassifier(data) {
    var classifier = data.classifier || {registered:[],saved:null,locked:null}, select = document.getElementById('local-classifier-select');
    select.textContent = '';
    var blank = document.createElement('option'); blank.value = ''; blank.textContent = localFallbackCopy.classifierNone; select.appendChild(blank);
    (classifier.registered || []).forEach(function(id) { var option = document.createElement('option'); option.value = id; option.textContent = id; select.appendChild(option); });
    var shown = classifier.locked && classifier.effective ? classifier.effective : classifier.saved || '';
    if (shown && (classifier.registered || []).indexOf(shown) < 0) { var other = document.createElement('option'); other.value = shown; other.textContent = shown + ' (not listed by the server)'; select.appendChild(other); }
    select.value = shown;
    select.disabled = !data.canManage || !!classifier.locked;
    document.getElementById('local-classifier-save').disabled = select.disabled;
    showLocalClassifierNote(classifier, shown);
    if (!(classifier.registered || []).length && data.discoveryErrors && data.discoveryErrors.omlx && !classifier.locked) document.getElementById('local-classifier-detail').textContent = localFallbackCopy.classifierServerDown;
    select.onchange = function() { showLocalClassifierNote(classifier, select.value); };
    document.getElementById('local-classifier-status').textContent = '';
}
function saveLocalClassifier(event) {
    event.preventDefault();
    var model = document.getElementById('local-classifier-select').value;
    if (!model) { document.getElementById('local-classifier-status').textContent = localFallbackCopy.classifierIntro; return Promise.resolve(); }
    document.getElementById('local-classifier-save').disabled = true;
    document.getElementById('local-classifier-status').textContent = localFallbackCopy.saving;
    return localCodingRequest('/classifier-preference', {model:model,revision:localCodingRevision}).then(function() {
        return loadLocalCoding(true);
    }).then(function() { document.getElementById('local-classifier-status').textContent = localFallbackCopy.saved; })
    .catch(function(error) { document.getElementById('local-classifier-status').textContent = error.message; document.getElementById('local-classifier-save').disabled = false; });
}
function showOllamaClassifierNote(classifier, chosen) {
    var detail = document.getElementById('local-ollama-classifier-detail');
    if (chosen && (classifier.registered || []).indexOf(chosen) < 0 && classifier.unavailable) detail.textContent = localFallbackCopy.ollamaClassifierUnavailable;
    else if (chosen && (classifier.qualified || []).every(function(tag) { return chosen !== tag && chosen.slice(-(tag.length + 1)) !== '/' + tag; })) detail.textContent = localFallbackCopy.classifierUnqualified;
    else detail.textContent = '';
}
function renderLocalOllamaClassifier(data) {
    var classifier = data.ollamaClassifier || {registered:[],qualified:[],saved:null}, select = document.getElementById('local-ollama-classifier-select');
    select.textContent = '';
    var blank = document.createElement('option'); blank.value = ''; blank.textContent = localFallbackCopy.classifierNone; select.appendChild(blank);
    (classifier.registered || []).forEach(function(id) { var option = document.createElement('option'); option.value = id; option.textContent = id; select.appendChild(option); });
    var shown = classifier.saved || '';
    if (shown && (classifier.registered || []).indexOf(shown) < 0) { var other = document.createElement('option'); other.value = shown; other.textContent = shown + ' (not installed)'; select.appendChild(other); }
    select.value = shown;
    select.disabled = !data.canManage;
    document.getElementById('local-ollama-classifier-save').disabled = select.disabled;
    showOllamaClassifierNote(classifier, shown);
    select.onchange = function() { showOllamaClassifierNote(classifier, select.value); };
    document.getElementById('local-ollama-classifier-status').textContent = '';
}
function saveLocalOllamaClassifier(event) {
    event.preventDefault();
    var model = document.getElementById('local-ollama-classifier-select').value;
    if (!model) { document.getElementById('local-ollama-classifier-status').textContent = localFallbackCopy.ollamaClassifierIntro; return Promise.resolve(); }
    document.getElementById('local-ollama-classifier-save').disabled = true;
    document.getElementById('local-ollama-classifier-status').textContent = localFallbackCopy.saving;
    return localCodingRequest('/ollama-classifier-preference', {model:model,revision:localCodingRevision}).then(function() {
        return loadLocalCoding(true);
    }).then(function() { document.getElementById('local-ollama-classifier-status').textContent = localFallbackCopy.saved; })
    .catch(function(error) { document.getElementById('local-ollama-classifier-status').textContent = error.message; document.getElementById('local-ollama-classifier-save').disabled = false; });
}
function renderLocalFallbackPanel(data) {
    var fallbacks = data.fallbacks || {value:{},limit:0,primaries:{}}, omlxLists = fallbacks.value || {};
    localFallbackState = {lists:{coder:(omlxLists.coder || []).slice(),reviewer:(omlxLists.reviewer || []).slice()},primaries:fallbacks.primaries || {},
        limit:fallbacks.limit || 0,invalid:!!fallbacks.invalid,inventory:(data.discovered && data.discovered.omlx) || [],memory:data.availableMemoryBytes,
        reserve:data.tuning && data.tuning.value ? data.tuning.value.reserveBytes : 0,canManage:!!data.canManage};
    renderLocalFallbacks();
    renderLocalKeepLoaded(data);
    renderLocalTuning(data);
    renderLocalClassifier(data);
    renderLocalOllamaClassifier(data);
}
`;
}
