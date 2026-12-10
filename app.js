const STORAGE_KEY = "garage-cases-v2";
const LAN_PENDING_KEY = `${STORAGE_KEY}-lan-pending`;
const SUPABASE_LOCAL_BACKUP_KEY = `${STORAGE_KEY}-pre-supabase`;
const deleteIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/></svg>';
let currentLanguage = ["en", "fr", "ar"].includes(localStorage.getItem("garage-language"))
  ? localStorage.getItem("garage-language")
  : "en";

const seed = { vehicles: [], cases: [], technicalIssues: [] };

let store = loadStore();
let activeCaseId = null;
let selectedVehicleId = null;
let editingTaskId = null;
let editingProblemId = null;
let standaloneTechnicalIssueDialog = false;
let editingIssueTaskId = null;
let activeIssueTaskKey = "";
let activeIssueVehicleId = "";
let activeTechnicalIssueKey = "";
let sharedRevision = 0;
let sharedReady = false;
let sharedSaveInProgress = false;
let queuedSharedSnapshot = null;
let sharedSaveTimer = null;
let sharedErrorMessage = "";
let lanSyncEnabled = false;
let lanSocket = null;
let lanRevision = 0;
let lanPendingSnapshot = null;
let lanInFlightSnapshot = null;
let lanDeferredMessage = null;
let lanReconnectDelay = 1000;
let lanReconnectTimer = null;
let lanSendTimer = null;
let lanErrorMessage = "";
let supabaseEnabled = false;
let supabaseClient = null;
let supabaseGarageId = null;
let supabaseRevision = 0;
let supabaseReady = false;
let supabaseRealtimeConnected = false;
let supabaseChannel = null;
let supabaseQueuedSnapshot = null;
let supabaseInFlightSnapshot = null;
let supabaseSaveInProgress = false;
let supabaseSaveTimer = null;
let supabaseRefreshTimer = null;
let supabaseDeferredSnapshot = null;
let supabaseAuthUserId = null;
let supabaseSetupInProgress = false;
let supabaseErrorMessage = "";

function loadStore() {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY)) || structuredClone(seed);
    data.vehicles = Array.isArray(data.vehicles) ? data.vehicles : [];
    data.technicalIssues = normalizeTechnicalIssues(data.technicalIssues);
    data.vehicles.forEach(vehicle => { vehicle.issueTasks = normalizeIssueTasks(vehicle.issueTasks); });
    data.cases.forEach(item => {
      item.faultCodes = normalizeFaultCodes(item.faultCodes);
      item.problemTags = normalizeProblemTags(item.problemTags);
    });
    return data;
  }
  catch { return structuredClone(seed); }
}
function normalizeFaultCodes(value) {
  const codes = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\r?\n/) : [];
  return codes.map(code => String(code ?? "").trim()).filter(Boolean);
}
function normalizeProblemTags(value) {
  if (!Array.isArray(value)) return [];
  return value.map((tag, index) => {
    if (typeof tag === "string") {
      return { id: `p-${index}-${tag}`, name: tag.trim(), description: "" };
    }
    return {
      id: String(tag?.id || `p-${index}-${tag?.name || ""}`),
      name: String(tag?.name || "").trim(),
      description: String(tag?.description || "").trim()
    };
  }).filter(tag => tag.name);
}
function normalizeIssueTasks(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = {};
  Object.entries(value).forEach(([key, tasks]) => {
    if (!Array.isArray(tasks)) return;
    result[key] = tasks.map((task, index) => ({
      id: String(task?.id || `it-${index}-${Date.now()}`),
      name: String(task?.name || "").trim(),
      result: String(task?.result || "").trim(),
      done: Boolean(task?.done),
      completedAt: String(task?.completedAt || "")
    })).filter(task => task.name);
  });
  return result;
}
function normalizeTechnicalIssues(value) {
  if (!Array.isArray(value)) return [];
  return value.map((issue, index) => ({
    id: String(issue?.id || `ti-${index}-${issue?.name || ""}`),
    name: String(issue?.name || "").trim(),
    description: String(issue?.description || "").trim(),
    tasks: normalizeIssueTasks({ tasks: Array.isArray(issue?.tasks) ? issue.tasks : [] }).tasks || []
  })).filter(issue => issue.name);
}
function technicalIssueKey(name) {
  return normalize(name);
}
function getTechnicalIssue(name) {
  const key = technicalIssueKey(name);
  return (store.technicalIssues || []).find(issue => technicalIssueKey(issue.name) === key);
}
function renderTechnicalIssueOptions() {
  const options = document.getElementById("technicalIssueOptions");
  if (!options) return;
  options.innerHTML = normalizeTechnicalIssues(store.technicalIssues)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(issue => `<option value="${escapeHtml(issue.name)}"></option>`)
    .join("");
}
function ensureTechnicalIssue(name, description = "") {
  store.technicalIssues = normalizeTechnicalIssues(store.technicalIssues);
  let issue = getTechnicalIssue(name);
  if (!issue) {
    issue = { id: `ti-${Date.now()}`, name: String(name).trim(), description: String(description).trim(), tasks: [] };
    store.technicalIssues.push(issue);
  } else if (description && !issue.description) {
    issue.description = String(description).trim();
  }
  return issue;
}
function issueTaskKey(name) {
  return normalize(name);
}
function sharedScriptAvailable() {
  return typeof google !== "undefined" && google.script && google.script.run;
}
function setSyncStatus(message, state = "") {
  const status = document.getElementById("syncStatus");
  status.textContent = message;
  status.className = `sync-status ${state}`;
}
function reportSharedError(context, error) {
  const message = `${context}: ${error.message}`;
  setSyncStatus("Sync error", "error");
  if (message !== sharedErrorMessage) showToast(message);
  sharedErrorMessage = message;
}
function callSharedServer(method, ...args) {
  return new Promise((resolve, reject) => {
    const runner = google.script.run
      .withSuccessHandler(resolve)
      .withFailureHandler(error => reject(new Error(error?.message || String(error))));
    if (method === "getSharedStore") runner.getSharedStore();
    else runner.saveSharedStore(...args);
  });
}
function applySharedSnapshot(snapshot) {
  const data = JSON.parse(snapshot.data);
  if (!data || !Array.isArray(data.vehicles) || !Array.isArray(data.cases)) {
    throw new Error("The shared sheet contains invalid app data.");
  }
  data.cases.forEach(item => {
    item.faultCodes = normalizeFaultCodes(item.faultCodes);
    item.problemTags = normalizeProblemTags(item.problemTags);
    item.tasks = Array.isArray(item.tasks) ? item.tasks : [];
    item.tasks.forEach(task => { task.result = task.result || ""; });
  });
  store = data;
  store.technicalIssues = normalizeTechnicalIssues(store.technicalIssues);
  sharedRevision = Number(snapshot.revision) || 0;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  renderCases();
  renderVehicles();
  renderTechnicalIssues();
  if (activeCaseId && getActiveCase()) renderDetail();
}
function hasActiveEditor() {
  return Boolean(document.querySelector("dialog[open]") ||
    (document.activeElement && document.activeElement.matches("input, textarea, select")));
}
async function flushSharedStore() {
  if (!sharedReady || sharedSaveInProgress || !queuedSharedSnapshot) return;
  const snapshot = queuedSharedSnapshot;
  queuedSharedSnapshot = null;
  sharedSaveInProgress = true;
  let retryScheduled = false;
  try {
    const result = await callSharedServer("saveSharedStore", snapshot, sharedRevision);
    if (!result.ok) {
      sharedRevision = Number(result.revision) || 0;
      const overwrite = window.confirm(
        "The shared sheet changed since your last sync. Overwrite your friend's latest changes with yours?"
      );
      if (overwrite) queuedSharedSnapshot = JSON.stringify(store);
      else if (result.data) {
        applySharedSnapshot(result);
        showToast("Loaded the latest shared data; your change was not saved");
      }
    } else {
      sharedRevision = Number(result.revision) || sharedRevision;
      sharedErrorMessage = "";
      setSyncStatus("Shared · synced", "connected");
    }
  } catch (error) {
    queuedSharedSnapshot = snapshot;
    reportSharedError("Could not sync to Google Sheets", error);
    setTimeout(flushSharedStore, 10000);
    retryScheduled = true;
  } finally {
    sharedSaveInProgress = false;
    if (queuedSharedSnapshot && !retryScheduled) setTimeout(flushSharedStore, 0);
  }
}
async function pollSharedStore() {
  try {
    if (sharedReady && !sharedSaveInProgress && !queuedSharedSnapshot && !hasActiveEditor()) {
      const snapshot = await callSharedServer("getSharedStore");
      if (snapshot.data && (Number(snapshot.revision) !== sharedRevision ||
          snapshot.data !== JSON.stringify(store))) {
        applySharedSnapshot(snapshot);
        showToast("Shared data updated");
      }
      sharedErrorMessage = "";
      setSyncStatus("Shared · synced", "connected");
    }
  } catch (error) {
    reportSharedError("Could not refresh shared data", error);
  } finally {
    if (sharedReady) setTimeout(pollSharedStore, 5000);
  }
}
async function initializeSharedStore() {
  sharedReady = false;
  if (!sharedScriptAvailable()) {
    setSyncStatus("Local only");
    return;
  }
  document.querySelector("main").inert = true;
  setSyncStatus("Connecting…");
  try {
    const snapshot = await callSharedServer("getSharedStore");
    sharedRevision = Number(snapshot.revision) || 0;
    sharedReady = true;
    if (snapshot.data) applySharedSnapshot(snapshot);
    else {
      queuedSharedSnapshot = JSON.stringify(store);
      await flushSharedStore();
    }
    if (!queuedSharedSnapshot) setSyncStatus("Shared · synced", "connected");
    setTimeout(pollSharedStore, 5000);
  } catch (error) {
    sharedReady = false;
    reportSharedError("Could not connect to Google Sheets", error);
  } finally {
    document.querySelector("main").inert = false;
  }
}
function saveStore() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  if (supabaseEnabled) {
    queueSupabaseSnapshot();
    return;
  }
  if (lanSyncEnabled) {
    queueLanSnapshot();
    return;
  }
  if (sharedScriptAvailable() && sharedReady) {
    queuedSharedSnapshot = JSON.stringify(store);
    setSyncStatus("Syncing…");
    clearTimeout(sharedSaveTimer);
    sharedSaveTimer = setTimeout(flushSharedStore, 500);
  }
}
function initializeSynchronization() {
  if (isSupabaseConfigured()) {
    initializeSupabaseAuth().catch(error => {
      reportSupabaseError("Could not initialize Supabase", error);
      showAuthDialog(`Supabase authentication is unavailable: ${error.message || error}`);
    });
    return;
  }
  if (sharedScriptAvailable()) {
    initializeSharedStore();
    return;
  }
  if (location.protocol === "http:") {
    initializeLanSync();
    return;
  }
  setSyncStatus(location.protocol === "https:" ? "Supabase not configured" : "Local only");
}
function isSupabaseConfigured() {
  const config = window.GARAGE_SUPABASE_CONFIG;
  return Boolean(
    config &&
    typeof config.projectUrl === "string" &&
    config.projectUrl.startsWith("https://") &&
    !config.projectUrl.includes("YOUR_PROJECT_REF") &&
    typeof config.publishableKey === "string" &&
    config.publishableKey.length > 10 &&
    !config.publishableKey.includes("YOUR_SUPABASE")
  );
}
function setAuthMessage(message, isError = false) {
  const target = document.getElementById("authMessage");
  target.textContent = message;
  target.classList.toggle("auth-error", isError);
}
function setSupabaseConnectedStatus() {
  if (supabaseRealtimeConnected) setSyncStatus("Connected", "connected");
  else setSyncStatus("Saved · Realtime reconnecting", "error");
}
function showAuthDialog(message, allowSignOut = false) {
  document.querySelector("main").inert = true;
  document.getElementById("authSignOutButton").hidden = !allowSignOut;
  setAuthMessage(message);
  const dialog = document.getElementById("authDialog");
  if (!dialog.open) dialog.showModal();
}
async function initializeSupabaseAuth() {
  supabaseEnabled = true;
  if (!window.supabase || typeof window.supabase.createClient !== "function") {
    throw new Error("Could not load the Supabase client. Check the network and refresh.");
  }
  const config = window.GARAGE_SUPABASE_CONFIG;
  supabaseClient = window.supabase.createClient(config.projectUrl, config.publishableKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
  document.querySelector("main").inert = true;
  setSyncStatus("Checking Supabase session…");
  supabaseClient.auth.onAuthStateChange((event, session) => {
    if (event === "SIGNED_OUT") {
      handleSupabaseSignedOut();
      return;
    }
    if (session) {
      initializeSupabaseSession(session).catch(error => {
        reportSupabaseError("Could not load the shared garage", error);
        showAuthDialog(`Could not load the shared garage: ${error.message || error}`, true);
      });
    }
  });
  const { data, error } = await supabaseClient.auth.getSession();
  if (error) throw error;
  if (data.session) {
    await initializeSupabaseSession(data.session);
  } else {
    setSyncStatus("Sign in required");
    showAuthDialog("Sign in with an authorized account to access shared records.");
  }
}
async function initializeSupabaseSession(session) {
  if (!session?.user?.id) throw new Error("Supabase returned an invalid user session.");
  if (supabaseAuthUserId === session.user.id && (supabaseReady || supabaseSetupInProgress)) return;
  supabaseAuthUserId = session.user.id;
  supabaseSetupInProgress = true;
  document.querySelector("main").inert = true;
  setSyncStatus("Checking garage access…");
  try {
    const { data: membership, error } = await supabaseClient
      .from("garage_members")
      .select("garage_id")
      .eq("user_id", session.user.id)
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    if (!membership) {
      supabaseGarageId = null;
      supabaseReady = false;
      setSyncStatus("Access not authorized", "error");
      showAuthDialog("This account is not a member of Garage Workshop yet. Ask the owner to add your account, then sign out and back in.", true);
      return;
    }

    supabaseGarageId = membership.garage_id;
    const snapshot = await fetchSupabaseSnapshot();
    const localData = localStorage.getItem(STORAGE_KEY);
    const hasPreviousLocalRecords = Boolean(
      localData && !localStorage.getItem(SUPABASE_LOCAL_BACKUP_KEY)
    );
    if (hasPreviousLocalRecords) {
      localStorage.setItem(SUPABASE_LOCAL_BACKUP_KEY, localData);
    }
    supabaseRevision = snapshot.revision;
    applySupabaseSnapshot(snapshot.data);
    supabaseReady = true;
    supabaseErrorMessage = "";
    updateAccountButton(session.user.email);
    document.getElementById("authDialog").close();
    document.querySelector("main").inert = false;
    subscribeToSupabaseChanges();
    if (hasPreviousLocalRecords) {
      showToast("Previous local records were preserved in this browser.");
    }
  } finally {
    supabaseSetupInProgress = false;
  }
}
async function fetchSupabaseSnapshot() {
  const { data, error } = await supabaseClient.rpc("get_garage_snapshot", {
    p_garage_id: supabaseGarageId
  });
  if (error) throw error;
  const revision = Number(data?.revision);
  const snapshot = data?.data;
  if (!Number.isInteger(revision) || revision < 0 ||
      !snapshot || !Array.isArray(snapshot.vehicles) || !Array.isArray(snapshot.cases)) {
    throw new Error("Supabase returned an invalid garage snapshot.");
  }
  snapshot.cases.forEach(item => {
    item.faultCodes = normalizeFaultCodes(item.faultCodes);
    item.problemTags = normalizeProblemTags(item.problemTags);
    item.tasks = Array.isArray(item.tasks) ? item.tasks : [];
    item.tasks.forEach(task => { task.result = task.result || ""; });
  });
  snapshot.technicalIssues = normalizeTechnicalIssues(snapshot.technicalIssues);
  return { revision, data: snapshot };
}
function applySupabaseSnapshot(data) {
  if (!data || !Array.isArray(data.vehicles) || !Array.isArray(data.cases)) {
    reportSupabaseError("The shared garage contains invalid data", new Error("Expected vehicle and case lists."));
    return;
  }
  data.cases.forEach(item => {
    item.faultCodes = normalizeFaultCodes(item.faultCodes);
    item.problemTags = normalizeProblemTags(item.problemTags);
    item.tasks = Array.isArray(item.tasks) ? item.tasks : [];
    item.tasks.forEach(task => { task.result = task.result || ""; });
  });
  store = data;
  store.technicalIssues = normalizeTechnicalIssues(store.technicalIssues);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  if (selectedVehicleId && !getVehicle(selectedVehicleId)) selectedVehicleId = null;
  if (activeCaseId && !getActiveCase()) {
    activeCaseId = null;
    showView("cases");
  }
  document.getElementById("allCasesButton").hidden = !selectedVehicleId;
  document.getElementById("casesHeading").textContent = selectedVehicleId
    ? `Cases — ${getVehicle(selectedVehicleId).model}`
    : "Cases";
  renderCases();
  renderVehicles();
  renderTechnicalIssues();
  if (activeCaseId) renderDetail();
}
function serializeSupabaseStore() {
  return {
    vehicles: store.vehicles,
    technicalIssues: normalizeTechnicalIssues(store.technicalIssues),
    cases: store.cases.map(item => ({
      ...item,
      faultCodes: normalizeFaultCodes(item.faultCodes),
      tasks: (item.tasks || []).map(task => ({ ...task, result: task.result || "" }))
    }))
  };
}
function queueSupabaseSnapshot() {
  if (!supabaseReady) return;
  const serialized = JSON.stringify(serializeSupabaseStore());
  if (supabaseQueuedSnapshot) {
    supabaseQueuedSnapshot.data = serialized;
  } else {
    supabaseQueuedSnapshot = { baseRevision: supabaseRevision, data: serialized };
  }
  setSyncStatus("Syncing…");
  clearTimeout(supabaseSaveTimer);
  supabaseSaveTimer = setTimeout(flushSupabaseSnapshot, 250);
}
async function flushSupabaseSnapshot() {
  supabaseSaveTimer = null;
  if (!supabaseReady || supabaseSaveInProgress || !supabaseQueuedSnapshot) return;
  const snapshot = supabaseQueuedSnapshot;
  supabaseQueuedSnapshot = null;
  supabaseSaveInProgress = true;
  supabaseInFlightSnapshot = snapshot.data;
  try {
    const { data, error } = await supabaseClient.rpc("apply_garage_snapshot", {
      p_garage_id: supabaseGarageId,
      p_snapshot: JSON.parse(snapshot.data),
      p_expected_revision: snapshot.baseRevision
    });
    if (error) throw error;
    if (!data?.ok) {
      const remote = await fetchSupabaseSnapshot();
      supabaseSaveInProgress = false;
      supabaseInFlightSnapshot = null;
      await handleSupabaseRemoteSnapshot(remote, true);
      return;
    }
    supabaseRevision = Number(data.revision);
    if (!Number.isInteger(supabaseRevision)) throw new Error("Supabase returned an invalid revision.");
    supabaseErrorMessage = "";
    if (supabaseQueuedSnapshot) supabaseQueuedSnapshot.baseRevision = supabaseRevision;
    setSupabaseConnectedStatus();
  } catch (error) {
    if (!supabaseQueuedSnapshot) supabaseQueuedSnapshot = snapshot;
    reportSupabaseError("Could not save shared records", error);
    clearTimeout(supabaseSaveTimer);
    supabaseSaveTimer = setTimeout(flushSupabaseSnapshot, 3000);
  } finally {
    supabaseSaveInProgress = false;
    supabaseInFlightSnapshot = null;
    if (supabaseDeferredSnapshot?.refresh && !hasActiveEditor()) {
      supabaseDeferredSnapshot = null;
      scheduleSupabaseRefresh();
    }
    if (supabaseQueuedSnapshot && supabaseReady && !supabaseSaveTimer) {
      supabaseSaveTimer = setTimeout(flushSupabaseSnapshot, 0);
    }
  }
}
function reportSupabaseError(context, error) {
  const message = `${context}: ${error?.message || String(error)}`;
  setSyncStatus("Supabase sync error", "error");
  if (message !== supabaseErrorMessage) showToast(message);
  supabaseErrorMessage = message;
}
function subscribeToSupabaseChanges() {
  if (supabaseChannel) supabaseClient.removeChannel(supabaseChannel);
  const channel = supabaseClient.channel(`garage-state-${supabaseGarageId}`)
    .on("postgres_changes", {
      event: "UPDATE",
      schema: "public",
      table: "garage_sync_state",
      filter: `garage_id=eq.${supabaseGarageId}`
    }, payload => {
      const revision = Number(payload.new?.revision);
      if (Number.isInteger(revision) && revision > supabaseRevision) scheduleSupabaseRefresh();
    })
    .subscribe(status => {
      if (supabaseChannel !== channel) return;
      if (status === "SUBSCRIBED") {
        supabaseRealtimeConnected = true;
        supabaseErrorMessage = "";
        setSyncStatus("Connected", "connected");
        scheduleSupabaseRefresh();
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        supabaseRealtimeConnected = false;
        setSyncStatus("Disconnected", "error");
      }
    });
  supabaseChannel = channel;
}
function scheduleSupabaseRefresh() {
  if (!supabaseReady) return;
  if (hasActiveEditor() || supabaseSaveInProgress) {
    supabaseDeferredSnapshot = { refresh: true };
    setSyncStatus("Update waiting", "error");
    return;
  }
  clearTimeout(supabaseRefreshTimer);
  supabaseRefreshTimer = setTimeout(refreshSupabaseSnapshot, 100);
}
async function refreshSupabaseSnapshot() {
  supabaseRefreshTimer = null;
  if (!supabaseReady) return;
  try {
    const snapshot = await fetchSupabaseSnapshot();
    await handleSupabaseRemoteSnapshot(snapshot, false);
  } catch (error) {
    reportSupabaseError("Could not refresh shared records", error);
  }
}
async function handleSupabaseRemoteSnapshot(snapshot, conflict) {
  if (snapshot.revision <= supabaseRevision) return;
  if (hasActiveEditor()) {
    supabaseDeferredSnapshot = { snapshot, conflict };
    setSyncStatus("Update waiting", "error");
    return;
  }
  if (supabaseQueuedSnapshot || conflict) {
    const localData = JSON.stringify(serializeSupabaseStore());
    if (JSON.stringify(snapshot.data) === localData) {
      supabaseRevision = snapshot.revision;
      supabaseQueuedSnapshot = null;
      setSupabaseConnectedStatus();
      return;
    }
    const keepLocal = window.confirm(
      "The shared garage changed while this device had unsaved changes. Press OK to replace the shared data with this device's version, or Cancel to load the latest shared version."
    );
    supabaseRevision = snapshot.revision;
    if (keepLocal) {
      supabaseQueuedSnapshot = { baseRevision: supabaseRevision, data: localData };
      setSyncStatus("Syncing…");
      clearTimeout(supabaseSaveTimer);
      supabaseSaveTimer = setTimeout(flushSupabaseSnapshot, 0);
    } else {
      supabaseQueuedSnapshot = null;
      applySupabaseSnapshot(snapshot.data);
      setSupabaseConnectedStatus();
      showToast("Loaded the latest shared records");
    }
    return;
  }
  applySupabaseSnapshot(snapshot.data);
  supabaseRevision = snapshot.revision;
  setSupabaseConnectedStatus();
  showToast("Shared records updated");
}
function applyDeferredSupabaseSnapshot() {
  if (!supabaseDeferredSnapshot || hasActiveEditor()) return;
  const deferred = supabaseDeferredSnapshot;
  supabaseDeferredSnapshot = null;
  if (deferred.refresh) {
    scheduleSupabaseRefresh();
  } else {
    handleSupabaseRemoteSnapshot(deferred.snapshot, deferred.conflict);
  }
}
function handleSupabaseSignedOut() {
  supabaseReady = false;
  supabaseRealtimeConnected = false;
  supabaseGarageId = null;
  supabaseAuthUserId = null;
  supabaseQueuedSnapshot = null;
  supabaseInFlightSnapshot = null;
  if (supabaseChannel) {
    supabaseClient.removeChannel(supabaseChannel);
    supabaseChannel = null;
  }
  document.querySelector("main").inert = true;
  setSyncStatus("Signed out");
  showAuthDialog("Sign in with an authorized account to access shared records.");
}
function updateAccountButton(email) {
  const button = document.getElementById("accountButton");
  button.textContent = email ? email.slice(0, 2).toUpperCase() : "WS";
  button.title = email ? `Signed in as ${email}. Click to sign out.` : "Workshop account";
  button.setAttribute("aria-label", email ? `Sign out ${email}` : "Workshop account");
}
async function performSupabaseAuth(action) {
  if (!supabaseClient) return;
  if (!document.getElementById("authForm").reportValidity()) return;
  const email = document.getElementById("authEmail").value.trim();
  const password = document.getElementById("authPassword").value;
  setAuthMessage(action === "signUp" ? "Creating account…" : "Signing in…");
  try {
    const result = action === "signUp"
      ? await supabaseClient.auth.signUp({
          email,
          password,
          options: { emailRedirectTo: location.href.split("#")[0] }
        })
      : await supabaseClient.auth.signInWithPassword({ email, password });
    if (result.error) throw result.error;
    if (action === "signUp" && !result.data.session) {
      setAuthMessage("Account created. Confirm the email, then sign in.");
    } else if (result.data.session) {
      await initializeSupabaseSession(result.data.session);
    }
  } catch (error) {
    setAuthMessage(error.message || "Authentication failed.", true);
  }
}
document.getElementById("authForm").addEventListener("submit", event => {
  event.preventDefault();
  performSupabaseAuth("signIn");
});
document.getElementById("authSignUpButton").addEventListener("click", () =>
  performSupabaseAuth("signUp"));
document.getElementById("authSignOutButton").addEventListener("click", async () => {
  if (!supabaseClient) return;
  const { error } = await supabaseClient.auth.signOut();
  if (error) reportSupabaseError("Could not sign out", error);
});
document.getElementById("accountButton").addEventListener("click", async () => {
  if (!supabaseEnabled || !supabaseClient || !supabaseReady) return;
  const { error } = await supabaseClient.auth.signOut();
  if (error) reportSupabaseError("Could not sign out", error);
});
function restoreLanPendingSnapshot() {
  try {
    const pending = JSON.parse(localStorage.getItem(LAN_PENDING_KEY));
    if (pending && Number.isInteger(pending.baseRevision) && typeof pending.data === "string") {
      JSON.parse(pending.data);
      return pending;
    }
  } catch (error) {
    console.error("Could not restore a pending LAN sync.", error);
  }
  localStorage.removeItem(LAN_PENDING_KEY);
  return null;
}
function persistLanPendingSnapshot() {
  if (lanPendingSnapshot) localStorage.setItem(LAN_PENDING_KEY, JSON.stringify(lanPendingSnapshot));
  else localStorage.removeItem(LAN_PENDING_KEY);
}
function initializeLanSync() {
  lanSyncEnabled = true;
  lanPendingSnapshot = restoreLanPendingSnapshot();
  setSyncStatus("Connecting…");
  connectLanSocket();
}
function connectLanSocket() {
  if (!lanSyncEnabled || lanSocket || lanReconnectTimer) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let socket;
  try {
    socket = new WebSocket(`${protocol}//${location.host}/ws`);
  } catch (error) {
    setSyncStatus("Disconnected", "error");
    const delay = lanReconnectDelay;
    lanReconnectDelay = Math.min(lanReconnectDelay * 2, 30000);
    lanReconnectTimer = setTimeout(() => {
      lanReconnectTimer = null;
      connectLanSocket();
    }, delay);
    return;
  }
  lanSocket = socket;
  socket.addEventListener("open", () => {
    setSyncStatus("Connected", "connected");
  });
  socket.addEventListener("message", event => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch (error) {
      reportLanError("The server sent an invalid sync message");
      return;
    }
    handleLanMessage(message);
  });
  socket.addEventListener("error", () => socket.close());
  socket.addEventListener("close", event => {
    if (lanSocket !== socket) return;
    lanSocket = null;
    lanInFlightSnapshot = null;
    if (event.code === 4401) {
      window.location.assign("/login");
      return;
    }
    setSyncStatus("Disconnected", "error");
    const delay = lanReconnectDelay;
    lanReconnectDelay = Math.min(lanReconnectDelay * 2, 30000);
    lanReconnectTimer = setTimeout(() => {
      lanReconnectTimer = null;
      connectLanSocket();
    }, delay);
  });
}
function reportLanError(message) {
  setSyncStatus("Sync error", "error");
  if (message !== lanErrorMessage) showToast(message);
  lanErrorMessage = message;
}
function queueLanSnapshot() {
  const serialized = JSON.stringify(store);
  if (lanPendingSnapshot) lanPendingSnapshot.data = serialized;
  else lanPendingSnapshot = { baseRevision: lanRevision, data: serialized };
  persistLanPendingSnapshot();
  const connected = lanSocket?.readyState === WebSocket.OPEN;
  setSyncStatus(connected ? "Syncing…" : "Disconnected", connected ? "connected" : "error");
  clearTimeout(lanSendTimer);
  lanSendTimer = setTimeout(sendLanSnapshot, 150);
}
function sendLanSnapshot() {
  if (!lanSocket || lanSocket.readyState !== WebSocket.OPEN || !lanPendingSnapshot || lanInFlightSnapshot) return;
  try {
    lanInFlightSnapshot = lanPendingSnapshot.data;
    lanSocket.send(JSON.stringify({
      type: "change",
      baseRevision: lanPendingSnapshot.baseRevision,
      data: JSON.parse(lanPendingSnapshot.data)
    }));
  } catch (error) {
    lanInFlightSnapshot = null;
    reportLanError(`Could not send changes to the LAN server: ${error.message}`);
  }
}
function sendLanInitialization() {
  if (!lanSocket || lanSocket.readyState !== WebSocket.OPEN) return;
  const serialized = JSON.stringify(store);
  lanPendingSnapshot = { baseRevision: 0, data: serialized };
  persistLanPendingSnapshot();
  lanInFlightSnapshot = serialized;
  try {
    lanSocket.send(JSON.stringify({ type: "initialize", data: JSON.parse(serialized) }));
  } catch (error) {
    lanInFlightSnapshot = null;
    reportLanError(`Could not initialize the shared data: ${error.message}`);
    lanSocket.close();
  }
}
function handleLanMessage(message) {
  if (!message || typeof message.type !== "string") {
    reportLanError("The server sent an unsupported sync message");
    return;
  }
  if (message.type === "snapshot") {
    handleLanSnapshot(message);
    return;
  }
  if (message.type === "saved") {
    lanRevision = Number(message.revision) || lanRevision;
    lanReconnectDelay = 1000;
    lanErrorMessage = "";
    const savedSnapshot = lanInFlightSnapshot;
    lanInFlightSnapshot = null;
    if (lanPendingSnapshot && lanPendingSnapshot.data === savedSnapshot) {
      lanPendingSnapshot = null;
      persistLanPendingSnapshot();
    } else if (lanPendingSnapshot) {
      lanPendingSnapshot.baseRevision = lanRevision;
      persistLanPendingSnapshot();
    }
    if (lanPendingSnapshot) {
      setTimeout(sendLanSnapshot, 0);
    } else {
      setSyncStatus("Connected", "connected");
    }
    return;
  }
  if (message.type === "conflict") {
    lanInFlightSnapshot = null;
    if (hasActiveEditor()) {
      lanDeferredMessage = message;
      setSyncStatus("Update waiting", "error");
      return;
    }
    resolveLanConflict(message);
    return;
  }
  if (message.type === "error") {
    lanInFlightSnapshot = null;
    reportLanError(message.message || "The LAN server could not save the change");
    if (message.retryable && lanPendingSnapshot) {
      const delay = lanReconnectDelay;
      lanReconnectDelay = Math.min(lanReconnectDelay * 2, 30000);
      setTimeout(sendLanSnapshot, delay);
    }
  }
}
function handleLanSnapshot(message) {
  if (!Number.isInteger(message.revision) || message.revision < 0) {
    reportLanError("The server sent an invalid data revision");
    return;
  }
  if (message.data === null) {
    lanRevision = message.revision;
    sendLanInitialization();
    return;
  }
  if (!message.data || !Array.isArray(message.data.vehicles) || !Array.isArray(message.data.cases)) {
    reportLanError("The server sent invalid garage data");
    return;
  }
  if (hasActiveEditor()) {
    if (!lanDeferredMessage || message.revision >= lanDeferredMessage.revision) {
      lanDeferredMessage = message;
    }
    setSyncStatus("Update waiting", "error");
    return;
  }

  lanRevision = message.revision;
  lanReconnectDelay = 1000;
  lanErrorMessage = "";
  const remoteData = JSON.stringify(message.data);
  if (lanPendingSnapshot && lanPendingSnapshot.data !== remoteData) {
    if (lanPendingSnapshot.baseRevision === lanRevision) {
      lanPendingSnapshot.baseRevision = lanRevision;
      persistLanPendingSnapshot();
      sendLanSnapshot();
    } else {
      resolveLanConflict(message);
    }
    return;
  }
  if (lanPendingSnapshot) {
    lanPendingSnapshot = null;
    persistLanPendingSnapshot();
  }
  if (remoteData !== JSON.stringify(store)) {
    applyLanSnapshot(message.data);
    showToast("Shared data updated");
  }
  setSyncStatus("Connected", "connected");
}
function resolveLanConflict(message) {
  if (message.data && JSON.stringify(message.data) === JSON.stringify(store)) {
    lanRevision = message.revision;
    lanPendingSnapshot = null;
    lanInFlightSnapshot = null;
    persistLanPendingSnapshot();
    setSyncStatus("Connected", "connected");
    return;
  }
  const keepLocal = window.confirm(
    "The shared data changed while this laptop had unsaved changes. Press OK to replace the shared data with this laptop's version, or Cancel to load the latest shared version."
  );
  lanRevision = message.revision;
  lanInFlightSnapshot = null;
  if (keepLocal) {
    lanPendingSnapshot = {
      baseRevision: lanRevision,
      data: JSON.stringify(store)
    };
    persistLanPendingSnapshot();
    setSyncStatus("Syncing…");
    sendLanSnapshot();
  } else {
    lanPendingSnapshot = null;
    persistLanPendingSnapshot();
    applyLanSnapshot(message.data);
    setSyncStatus("Connected", "connected");
    showToast("Loaded the latest shared data");
  }
}
function applyLanSnapshot(data) {
  if (!data || !Array.isArray(data.vehicles) || !Array.isArray(data.cases)) {
    reportLanError("The server sent invalid garage data");
    return;
  }
  data.cases.forEach(item => {
    item.faultCodes = normalizeFaultCodes(item.faultCodes);
    item.problemTags = normalizeProblemTags(item.problemTags);
    item.tasks = Array.isArray(item.tasks) ? item.tasks : [];
    item.tasks.forEach(task => { task.result = task.result || ""; });
  });
  store = data;
  store.technicalIssues = normalizeTechnicalIssues(store.technicalIssues);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  if (selectedVehicleId && !getVehicle(selectedVehicleId)) selectedVehicleId = null;
  if (activeCaseId && !getActiveCase()) {
    activeCaseId = null;
    showView("cases");
  }
  document.getElementById("allCasesButton").hidden = !selectedVehicleId;
  document.getElementById("casesHeading").textContent = selectedVehicleId
    ? `Cases — ${getVehicle(selectedVehicleId).model}`
    : "Cases";
  renderCases();
  renderVehicles();
  renderTechnicalIssues();
  if (activeCaseId) renderDetail();
}
function applyDeferredLanMessage() {
  if (!lanDeferredMessage || hasActiveEditor()) return;
  const message = lanDeferredMessage;
  lanDeferredMessage = null;
  handleLanMessage(message);
}
function applyDeferredSyncUpdates() {
  setTimeout(() => {
    applyDeferredLanMessage();
    applyDeferredSupabaseSnapshot();
  }, 0);
}
document.addEventListener("focusout", applyDeferredSyncUpdates);
document.querySelectorAll("dialog").forEach(dialog =>
  dialog.addEventListener("close", applyDeferredSyncUpdates));
function escapeHtml(value) {
  const span = document.createElement("span");
  span.textContent = value ?? "";
  return span.innerHTML;
}
function normalize(value) { return value.trim().toUpperCase().replace(/[\s-]+/g, ""); }
function formatDate(value, withTime = false) {
  if (!value) return "";
  const date = new Date(value.includes("T") ? value : `${value}T12:00:00`);
  const locale = currentLanguage === "fr" ? "fr-FR" : currentLanguage === "ar" ? "ar" : "en-GB";
  return new Intl.DateTimeFormat(locale, withTime
    ? { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }
    : { day: "2-digit", month: "short", year: "numeric" }).format(date).replace(",", " ·");
}
function getVehicle(id) { return store.vehicles.find(vehicle => vehicle.id === id); }
function getActiveCase() { return store.cases.find(item => item.id === activeCaseId); }

function renderCases() {
  const search = document.getElementById("caseSearch").value.trim().toLowerCase();
  const cases = store.cases
    .filter(item => {
      if (selectedVehicleId && item.vehicleId !== selectedVehicleId) return false;
      if (!selectedVehicleId && item.status !== "open") return false;
      const vehicle = getVehicle(item.vehicleId);
      const haystack = `${vehicle?.model} ${vehicle?.identifier} ${item.complaint}`.toLowerCase();
      return haystack.includes(search);
    })
    .sort((a, b) => a.entryDate.localeCompare(b.entryDate));

  document.getElementById("caseCount").textContent =
    `${cases.length} ${cases.length === 1 ? "case" : "cases"}`;
  document.getElementById("emptyCases").hidden = cases.length !== 0;
  document.getElementById("casesTable").innerHTML = cases.map(item => {
    const vehicle = getVehicle(item.vehicleId);
    const done = item.tasks.filter(task => task.done).length;
    return `
      <tr class="case-row" data-id="${item.id}" tabindex="0">
        <td><strong>${escapeHtml(vehicle?.model || "Unknown vehicle")}</strong></td>
        <td>${escapeHtml(vehicle?.identifier || "—")}</td>
        <td class="complaint-cell">${escapeHtml(item.complaint)}</td>
        <td>${formatDate(item.entryDate)}</td>
        <td><span class="task-count">${done}/${item.tasks.length}</span></td>
        <td><span class="status-badge ${item.status === "closed" ? "closed" : ""}"><span></span>${item.status === "closed" ? "Closed" : "Open"}</span></td>
        <td class="table-action-cell"><button class="button icon-only delete-case-button" data-id="${item.id}" type="button" aria-label="Delete case #${item.number}" title="Delete case">${deleteIcon}</button></td>
      </tr>`;
  }).join("");
}

function renderVehicles() {
  document.getElementById("vehiclesList").innerHTML = store.vehicles.map(vehicle => {
    const caseCount = store.cases.filter(item => item.vehicleId === vehicle.id && item.status === "open").length;
    return `<tr class="vehicle-row" data-id="${vehicle.id}" tabindex="0" aria-label="View cases for ${escapeHtml(vehicle.model)}">
      <td><strong>${escapeHtml(vehicle.model)}</strong></td>
      <td>${escapeHtml(vehicle.identifier || "—")}</td>
      <td>${caseCount}</td>
      <td class="table-action-cell"><button class="button icon-only delete-vehicle-button" data-id="${vehicle.id}" type="button" aria-label="Delete ${escapeHtml(vehicle.model)}" title="Delete vehicle">${deleteIcon}</button></td>
    </tr>`;
  }).join("");
  document.getElementById("emptyVehicles").hidden = store.vehicles.length !== 0;
}

function renderTechnicalIssues() {
  const issuesList = document.getElementById("issuesList");
  if (!issuesList) return;
  if (!document.getElementById("technicalIssuesTable") || !document.getElementById("issuesTable")) {
    issuesList.classList.add("table-card");
    issuesList.innerHTML = `
      <table id="technicalIssuesTable" class="technical-issues-table">
        <thead><tr><th>Vehicles</th><th>Technical problem</th><th>Remaining tasks</th><th>Actions</th></tr></thead>
        <tbody id="issuesTable"></tbody>
      </table>`;
  }
  if (!document.getElementById("emptyIssues")) {
    const emptyState = document.createElement("div");
    emptyState.id = "emptyIssues";
    emptyState.className = "empty-state";
    emptyState.hidden = true;
    emptyState.textContent = "No technical issues recorded.";
    issuesList.append(emptyState);
  }
  const search = document.getElementById("issueSearch").value.trim().toLowerCase();
  const groups = new Map();

  store.technicalIssues = normalizeTechnicalIssues(store.technicalIssues);
  store.cases.forEach(item => {
    item.problemTags = normalizeProblemTags(item.problemTags);
    item.problemTags.forEach(tag => {
      const key = technicalIssueKey(tag.name);
      if (!key) return;
      ensureTechnicalIssue(tag.name, tag.description);
      if (!groups.has(key)) {
        groups.set(key, { name: tag.name, descriptions: new Map(), vehicles: new Map() });
      }
      const group = groups.get(key);
      if (tag.description) group.descriptions.set(tag.description.toLowerCase(), tag.description);
      const vehicle = getVehicle(item.vehicleId);
      if (!vehicle) return;
      if (!group.vehicles.has(vehicle.id)) {
        group.vehicles.set(vehicle.id, { vehicle, cases: [] });
      }
      group.vehicles.get(vehicle.id).cases.push(item);
    });
  });
  store.technicalIssues.forEach(issue => {
    const key = technicalIssueKey(issue.name);
    if (!groups.has(key)) {
      groups.set(key, { name: issue.name, descriptions: new Map(), vehicles: new Map() });
    }
    if (issue.description) {
      groups.get(key).descriptions.set(issue.description.toLowerCase(), issue.description);
    }
  });

  const issues = Array.from(groups.values()).map(issue => {
    const tasks = getTechnicalIssue(issue.name)?.tasks || [];
    return {
      ...issue,
      remainingTasks: tasks.filter(task => !task.done).length,
      taskText: tasks.map(task => `${task.name} ${task.result}`).join(" ")
    };
  }).filter(issue => {
    const vehicleText = Array.from(issue.vehicles.values())
      .map(entry => `${entry.vehicle.model} ${entry.vehicle.identifier} ${entry.vehicle.vin || ""}`)
      .join(" ");
    return `${issue.name} ${Array.from(issue.descriptions.values()).join(" ")} ${vehicleText} ${issue.taskText}`
      .toLowerCase().includes(search);
  }).sort((a, b) => b.remainingTasks - a.remainingTasks || a.name.localeCompare(b.name));

  document.getElementById("issueCount").textContent =
    `${issues.length} ${issues.length === 1 ? "issue" : "issues"}`;
  document.getElementById("emptyIssues").hidden = issues.length !== 0;
  document.getElementById("technicalIssuesTable").hidden = issues.length === 0;
  document.getElementById("issuesTable").innerHTML = issues.map(issue => {
    const vehicleEntries = Array.from(issue.vehicles.values());
    const issueRecord = getTechnicalIssue(issue.name);
    const description = Array.from(issue.descriptions.values()).join(" · ") || issueRecord?.description || "";
    return `
      <tr class="technical-issue-row" data-issue-name="${escapeHtml(issue.name)}" tabindex="0">
        <td><span class="issue-count">${vehicleEntries.length} ${vehicleEntries.length === 1 ? "vehicle" : "vehicles"}</span></td>
        <td class="technical-issue-cell">
          <strong>${escapeHtml(issue.name)}</strong>
          ${description ? `<span class="technical-issue-description">${escapeHtml(description)}</span>` : ""}
        </td>
        <td><span class="task-count">${issue.remainingTasks}</span></td>
        <td class="issue-actions-cell">
          <button class="button secondary issue-open-button" type="button" data-issue-name="${escapeHtml(issue.name)}">Open issue</button>
          <button class="button icon-only delete-technical-issue-button" type="button" data-issue-name="${escapeHtml(issue.name)}" aria-label="Delete technical issue" title="Delete technical issue">${deleteIcon}</button>
        </td>
      </tr>`;
  }).join("");
  renderTechnicalIssueOptions();
}

function deleteTechnicalIssue(name) {
  const key = technicalIssueKey(name);
  const issue = getTechnicalIssue(name);
  if (!issue) return;
  const confirmation = `${issue.name}\n\n${translateText("Deleting this issue also removes its tag from all linked cases and deletes its shared tasks. Continue?")}`;
  if (!window.confirm(confirmation)) return;

  store.cases.forEach(item => {
    item.problemTags = normalizeProblemTags(item.problemTags)
      .filter(tag => technicalIssueKey(tag.name) !== key);
  });
  store.technicalIssues = normalizeTechnicalIssues(store.technicalIssues)
    .filter(entry => technicalIssueKey(entry.name) !== key);
  saveStore();
  renderTechnicalIssues();
  renderCases();
  showToast("Technical issue deleted");
}

function showView(name) {
  ["casesView", "vehiclesView", "issuesView", "issueDetailView", "detailView"].forEach(id => {
    document.getElementById(id).hidden = id !== `${name}View`;
  });
  document.querySelectorAll(".nav-link").forEach(button =>
    button.classList.toggle("active", button.dataset.view === name));
}

function openVehicleCases(vehicleId) {
  selectedVehicleId = vehicleId;
  const vehicle = getVehicle(vehicleId);
  document.getElementById("casesHeading").textContent =
    vehicle ? `Cases — ${vehicle.model}` : "Cases";
  document.getElementById("allCasesButton").hidden = !vehicleId;
  document.getElementById("caseSearch").value = "";
  showView("cases");
  renderCases();
}

function openCase(id) {
  activeCaseId = id;
  renderDetail();
  showView("detail");
}

function deleteCase(id) {
  const item = store.cases.find(entry => entry.id === id);
  if (!item) return;
  const vehicle = getVehicle(item.vehicleId);
  if (!window.confirm(`Delete case #${item.number} for ${vehicle?.model || "this vehicle"}? This cannot be undone.`)) return;

  store.cases = store.cases.filter(entry => entry.id !== id);
  activeCaseId = null;
  saveStore();
  renderCases();
  renderVehicles();
  renderTechnicalIssues();
  renderTechnicalIssues();
  showView("cases");
  showToast(`Case #${item.number} deleted`);
}

function deleteVehicle(id) {
  const vehicle = getVehicle(id);
  if (!vehicle) return;
  const linkedCases = store.cases.filter(item => item.vehicleId === id);
  const caseDescription = linkedCases.length
    ? ` and its ${linkedCases.length} linked ${linkedCases.length === 1 ? "case" : "cases"}`
    : "";
  if (!window.confirm(`Delete vehicle ${vehicle.model}${caseDescription}? This cannot be undone.`)) return;

  store.vehicles = store.vehicles.filter(item => item.id !== id);
  store.cases = store.cases.filter(item => item.vehicleId !== id);
  if (selectedVehicleId === id) {
    selectedVehicleId = null;
    document.getElementById("casesHeading").textContent = "Cases";
    document.getElementById("allCasesButton").hidden = true;
    document.getElementById("caseSearch").value = "";
  }
  activeCaseId = null;
  saveStore();
  renderVehicles();
  renderCases();
  renderTechnicalIssues();
  showView("vehicles");
  showToast(`Vehicle${linkedCases.length ? " and linked cases" : ""} deleted`);
}

function diagnosticConclusionFor(item) {
  if (typeof item.diagnosticConclusion === "string" && item.diagnosticConclusion.trim()) {
    return item.diagnosticConclusion;
  }
  return [
    item.notes ? `Diagnostic notes:\n${item.notes}` : "",
    item.cause ? `Cause found:\n${item.cause}` : "",
    item.solution ? `Solution:\n${item.solution}` : ""
  ].filter(Boolean).join("\n\n");
}

function renderDetail() {
  const item = getActiveCase();
  if (!item) return;
  const vehicle = getVehicle(item.vehicleId);
  document.getElementById("caseNumber").textContent = `#${item.number}`;
  document.getElementById("vehicleTitle").textContent = vehicle?.model || "Unknown vehicle";
  document.getElementById("vehicleMeta").innerHTML =
    `VIN <strong>${escapeHtml(vehicle?.identifier || "—")}</strong> · ${Number(item.mileage || 0).toLocaleString("en-US")} km · Opened ${formatDate(item.entryDate)}`;
  document.getElementById("detailModel").textContent = vehicle?.model || "—";
  document.getElementById("detailPlate").textContent = vehicle?.identifier || "—";
  document.getElementById("detailVin").textContent = vehicle?.vin || "Not recorded";
  document.getElementById("detailMileage").textContent = `${Number(item.mileage || 0).toLocaleString("en-US")} km`;
  document.getElementById("detailEntryDate").textContent = formatDate(item.entryDate);
  document.getElementById("complaintText").textContent = `“${item.complaint}”`;
  renderFaultCodes(item);
  renderProblems(item);
  document.getElementById("diagnosticConclusion").value = diagnosticConclusionFor(item);
  const closed = item.status === "closed";
  const badge = document.getElementById("statusBadge");
  badge.className = `status-badge ${closed ? "closed" : ""}`;
  badge.innerHTML = `<span></span>${closed ? "Closed · Delivered" : "In diagnosis"}`;
  document.getElementById("closeButton").disabled = closed;
  document.getElementById("closeButton").textContent = closed ? "Case closed" : "Close case";
  renderTasks();
  renderTimeline();
}

function renderTasks() {
  const item = getActiveCase();
  document.getElementById("taskList").innerHTML = item.tasks.map(task => `
    <div class="task-row ${task.done ? "done" : ""}" data-id="${task.id}">
      <button class="task-check" type="button" aria-label="${task.done ? "Mark incomplete" : "Mark complete"}">${task.done ? "✓" : ""}</button>
      <div class="task-copy">
        <span class="task-name">${escapeHtml(task.name)}</span>
        <span class="task-result"><strong>Result:</strong> ${escapeHtml(task.result || "Not recorded")}</span>
      </div>
      <span class="task-time">${task.done ? formatDate(task.completedAt, true) : "Pending"}</span>
      <button class="task-edit" type="button" aria-label="Edit task">Edit</button>
      <button class="task-remove" type="button" aria-label="Remove task">×</button>
    </div>`).join("");
}

function renderFaultCodes(item = getActiveCase()) {
  const codes = normalizeFaultCodes(item?.faultCodes);
  if (item) item.faultCodes = codes;
  document.getElementById("faultCodeList").innerHTML = codes.map((code, index) => `
    <span class="fault-code-chip">
      <span>${escapeHtml(code)}</span>
      <button class="fault-code-remove" type="button" data-index="${index}" aria-label="Remove fault code ${escapeHtml(code)}" title="Remove fault code">×</button>
    </span>`).join("");
}

function renderProblems(item = getActiveCase()) {
  if (!item) return;
  item.problemTags = normalizeProblemTags(item.problemTags);
  document.getElementById("problemList").innerHTML = item.problemTags.map(tag => `
    <div class="problem-chip" data-id="${escapeHtml(tag.id)}">
      <div class="problem-chip-copy">
        <span class="problem-chip-name">${escapeHtml(tag.name)}</span>
        <span class="problem-chip-description">${escapeHtml(tag.description || "No description")}</span>
      </div>
      <button class="problem-edit" type="button" aria-label="Edit problem ${escapeHtml(tag.name)}">Edit</button>
      <button class="problem-remove" type="button" aria-label="Remove problem ${escapeHtml(tag.name)}">×</button>
    </div>`).join("");
}

function addFaultCode(input) {
  const code = input.value.trim();
  const item = getActiveCase();
  if (!item || !code) return;
  item.faultCodes = normalizeFaultCodes(item.faultCodes);
  if (item.faultCodes.some(existing => existing.toLowerCase() === code.toLowerCase())) {
    input.value = "";
    showToast("Fault code already added");
    return;
  }
  item.faultCodes.push(code);
  input.value = "";
  saveStore();
  renderFaultCodes(item);
  input.focus();
}

function openTaskDialog(task = null) {
  editingTaskId = task ? task.id : null;
  document.getElementById("taskDialogTitle").textContent = task ? "Edit task" : "Add task";
  document.getElementById("saveTaskButton").textContent = task ? "Save task" : "Add task";
  document.getElementById("taskNameInput").value = task?.name || "";
  document.getElementById("taskResultInput").value = task?.result || "";
  document.getElementById("taskDialog").showModal();
}

function renderTimeline() {
  const item = getActiveCase();
  const entries = [{ title: "Case opened", date: formatDate(item.entryDate) }, { title: "Diagnosis started", date: "Current stage" }];
  if (item.status === "closed") entries.push({ title: "Vehicle delivered", date: formatDate(item.deliveryDate) });
  document.getElementById("timeline").innerHTML = entries.map((entry, index) => `
    <div class="timeline-item ${index === entries.length - 1 ? "current" : ""}">
      <span class="timeline-dot"></span><strong>${escapeHtml(entry.title)}</strong><span>${escapeHtml(entry.date)}</span>
    </div>`).join("");
}

function showToast(message) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 2200);
}

function populateVehicleSelect() {
  document.getElementById("newCaseVehicle").innerHTML = store.vehicles.map(vehicle =>
    `<option value="${vehicle.id}">${escapeHtml(vehicle.model)} — ${escapeHtml(vehicle.identifier)}</option>`
  ).join("");
}

function excelColumn(index) {
  let name = "";
  while (index > 0) {
    const remainder = (index - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    index = Math.floor((index - 1) / 26);
  }
  return name;
}

function worksheetXml(rows) {
  const cells = rows.map((row, rowIndex) => `
    <row r="${rowIndex + 1}">${row.map((value, columnIndex) => {
      const reference = `${excelColumn(columnIndex + 1)}${rowIndex + 1}`;
      if (typeof value === "number" && Number.isFinite(value)) {
        return `<c r="${reference}" t="n"><v>${value}</v></c>`;
      }
      if (typeof value === "boolean") {
        return `<c r="${reference}" t="b"><v>${value ? 1 : 0}</v></c>`;
      }
      const text = String(value ?? "")
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
      return `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
    }).join("")}</row>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>${cells}</sheetData>
    </worksheet>`;
}

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xEDB88320 : 0);
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function createXlsxBlob(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;

  entries.forEach(entry => {
    const name = encoder.encode(entry.name);
    const data = encoder.encode(entry.contents);
    const checksum = crc32(data);
    const localHeader = new Uint8Array(30);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, 0x04034B50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(12, 0x21, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, name.length, true);
    localParts.push(localHeader, name, data);

    const centralHeader = new Uint8Array(46);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, 0x02014B50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(14, 0x21, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint32(42, localOffset, true);
    centralParts.push(centralHeader, name);
    localOffset += localHeader.length + name.length + data.length;
  });

  const centralSize = centralParts.reduce((size, part) => size + part.length, 0);
  const endRecord = new Uint8Array(22);
  const endView = new DataView(endRecord.buffer);
  endView.setUint32(0, 0x06054B50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, localOffset, true);
  return new Blob([...localParts, ...centralParts, endRecord], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  });
}

function createBackupWorkbook() {
  const sheets = [
    {
      name: "Technical Issues",
      rows: [
        ["Issue ID", "Issue Name", "Description", "Tasks"],
        ...normalizeTechnicalIssues(store.technicalIssues).map(issue => [
          issue.id,
          issue.name,
          issue.description,
          JSON.stringify(issue.tasks)
        ])
      ]
    },
    {
      name: "Vehicles",
      rows: [
        ["Vehicle ID", "Model", "Plate / Identifier", "VIN", "Open Cases", "Total Cases", "Technical Issue Tasks"],
        ...store.vehicles.map(vehicle => {
          const cases = store.cases.filter(item => item.vehicleId === vehicle.id);
          return [
            vehicle.id, vehicle.model, vehicle.identifier, vehicle.vin || "",
            cases.filter(item => item.status === "open").length, cases.length,
            JSON.stringify(normalizeIssueTasks(vehicle.issueTasks))
          ];
        })
      ]
    },
    {
      name: "Cases",
      rows: [
        ["Case ID", "Case Number", "Vehicle ID", "Vehicle Model", "Plate / Identifier", "VIN",
          "Mileage (km)", "Entry Date", "Complaint", "Fault Codes", "Technical Problems", "Status", "Delivery Date",
          "Diagnostic Conclusion"],
        ...store.cases.map(item => {
          const vehicle = getVehicle(item.vehicleId);
          return [
            item.id, Number(item.number), item.vehicleId, vehicle?.model || "Unknown vehicle",
            vehicle?.identifier || "", vehicle?.vin || "", Number(item.mileage || 0),
            item.entryDate || "", item.complaint || "", normalizeFaultCodes(item.faultCodes).join(", "),
            JSON.stringify(normalizeProblemTags(item.problemTags)), item.status || "open",
            item.deliveryDate || "", diagnosticConclusionFor(item)
          ];
        })
      ]
    },
    {
      name: "Tasks",
      rows: [
        ["Case ID", "Case Number", "Vehicle Model", "Task ID", "Task", "Diagnosis Result", "Status", "Completed At"],
        ...store.cases.flatMap(item => item.tasks.map(task => [
          item.id, Number(item.number), getVehicle(item.vehicleId)?.model || "Unknown vehicle",
          task.id, task.name, task.result || "", task.done ? "Completed" : "Pending", task.completedAt || ""
        ]))
      ]
    }
  ];

  const workbookRelations = sheets.map((sheet, index) =>
    `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("");
  const relationshipEntries = sheets.map((sheet, index) =>
    `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("");
  const contentTypes = sheets.map((sheet, index) =>
    `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("");
  const entries = [
    {
      name: "[Content_Types].xml",
      contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
          <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
          <Default Extension="xml" ContentType="application/xml"/>
          <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
          ${contentTypes}
        </Types>`
    },
    {
      name: "_rels/.rels",
      contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
        </Relationships>`
    },
    {
      name: "xl/workbook.xml",
      contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets>${workbookRelations}</sheets>
        </workbook>`
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          ${relationshipEntries}
        </Relationships>`
    },
    ...sheets.map((sheet, index) => ({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      contents: worksheetXml(sheet.rows)
    }))
  ];
  return createXlsxBlob(entries);
}

const XLSX_MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const XLSX_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const XLSX_OFFICE_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MAX_XLSX_IMPORT_BYTES = 25 * 1024 * 1024;
const MAX_XLSX_XML_BYTES = 50 * 1024 * 1024;

function isWorkbookXmlPath(path) {
  return path === "xl/workbook.xml" ||
    path === "xl/_rels/workbook.xml.rels" ||
    path === "xl/sharedStrings.xml" ||
    /^xl\/worksheets\/sheet[^/]+\.xml$/i.test(path);
}

async function readWorkbookXmlFiles(file) {
  if (file.size > MAX_XLSX_IMPORT_BYTES) throw new Error("The Excel file is larger than 25 MB.");
  const buffer = await file.arrayBuffer();
  const view = new DataView(buffer);
  const firstPossibleEnd = Math.max(0, buffer.byteLength - 22 - 65535);
  let endOffset = -1;
  for (let offset = buffer.byteLength - 22; offset >= firstPossibleEnd; offset--) {
    if (view.getUint32(offset, true) === 0x06054B50 &&
        offset + 22 + view.getUint16(offset + 20, true) <= buffer.byteLength) {
      endOffset = offset;
      break;
    }
  }
  if (endOffset < 0) throw new Error("This is not a valid .xlsx workbook.");
  if (view.getUint16(endOffset + 4, true) !== 0 ||
      view.getUint16(endOffset + 6, true) !== 0 ||
      view.getUint16(endOffset + 8, true) !== view.getUint16(endOffset + 10, true)) {
    throw new Error("Multi-part Excel files are not supported.");
  }

  const entryCount = view.getUint16(endOffset + 10, true);
  const directorySize = view.getUint32(endOffset + 12, true);
  const directoryOffset = view.getUint32(endOffset + 16, true);
  if (entryCount === 0xFFFF || directorySize === 0xFFFFFFFF ||
      directoryOffset === 0xFFFFFFFF || directoryOffset + directorySize > endOffset) {
    throw new Error("This Excel workbook uses an unsupported ZIP format.");
  }

  const decoder = new TextDecoder("utf-8");
  const files = new Map();
  let totalXmlBytes = 0;
  let offset = directoryOffset;
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > buffer.byteLength || view.getUint32(offset, true) !== 0x02014B50) {
      throw new Error("The Excel workbook has a damaged file directory.");
    }
    const flags = view.getUint16(offset + 8, true);
    const compression = view.getUint16(offset + 10, true);
    const checksum = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const entryEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > buffer.byteLength || compressedSize === 0xFFFFFFFF ||
        uncompressedSize === 0xFFFFFFFF || localOffset === 0xFFFFFFFF) {
      throw new Error("This Excel workbook uses an unsupported ZIP format.");
    }

    const path = decoder.decode(new Uint8Array(buffer, offset + 46, nameLength));
    offset = entryEnd;
    if (!isWorkbookXmlPath(path)) continue;
    if (flags & 1) throw new Error("Password-protected Excel files are not supported.");
    if (uncompressedSize > MAX_XLSX_XML_BYTES ||
        totalXmlBytes + uncompressedSize > MAX_XLSX_XML_BYTES) {
      throw new Error("The Excel workbook contains too much data to import.");
    }
    if (localOffset + 30 > buffer.byteLength || view.getUint32(localOffset, true) !== 0x04034B50) {
      throw new Error("The Excel workbook contains a damaged file entry.");
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    if (dataOffset + compressedSize > buffer.byteLength) {
      throw new Error("The Excel workbook contains a truncated file entry.");
    }

    const compressed = new Uint8Array(buffer, dataOffset, compressedSize);
    let contents;
    if (compression === 0) {
      contents = compressed;
    } else if (compression === 8) {
      if (typeof DecompressionStream === "undefined") {
        throw new Error("Use a current version of Chrome or Edge to import this compressed Excel file.");
      }
      try {
        const stream = new Blob([compressed]).stream()
          .pipeThrough(new DecompressionStream("deflate-raw"));
        contents = new Uint8Array(await new Response(stream).arrayBuffer());
      } catch (error) {
        throw new Error(`Could not decompress an Excel workbook file: ${error.message}`);
      }
    } else {
      throw new Error("This Excel workbook uses an unsupported compression method.");
    }
    if (contents.length !== uncompressedSize || crc32(contents) !== checksum) {
      throw new Error("An Excel workbook file failed its integrity check.");
    }
    totalXmlBytes += contents.length;
    files.set(path, decoder.decode(contents));
  }
  return files;
}

function parseWorkbookXml(xml, description) {
  const document = new DOMParser().parseFromString(xml, "application/xml");
  if (document.getElementsByTagName("parsererror").length) {
    throw new Error(`The Excel workbook has invalid ${description} XML.`);
  }
  return document;
}

function workbookPath(target) {
  const segments = (target.startsWith("/") ? target.slice(1) : `xl/${target}`).split("/");
  const normalized = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") normalized.pop();
    else normalized.push(segment);
  }
  return normalized.join("/");
}

function workbookSheets(files) {
  const workbookXml = files.get("xl/workbook.xml");
  const relationshipsXml = files.get("xl/_rels/workbook.xml.rels");
  if (!workbookXml || !relationshipsXml) throw new Error("This file is not a Garage Workshop Excel backup.");
  const workbook = parseWorkbookXml(workbookXml, "workbook");
  const relationships = parseWorkbookXml(relationshipsXml, "relationship");
  const targets = new Map(
    Array.from(relationships.getElementsByTagNameNS(XLSX_REL_NS, "Relationship"), relationship => [
      relationship.getAttribute("Id"),
      relationship.getAttribute("Target")
    ])
  );
  const sheets = new Map();
  for (const sheet of workbook.getElementsByTagNameNS(XLSX_MAIN_NS, "sheet")) {
    const id = sheet.getAttributeNS(XLSX_OFFICE_REL_NS, "id");
    const target = targets.get(id);
    if (!id || !target) continue;
    if (Array.from(relationships.getElementsByTagNameNS(XLSX_REL_NS, "Relationship"))
      .some(relationship => relationship.getAttribute("Id") === id &&
        relationship.getAttribute("TargetMode") === "External")) {
      throw new Error("External worksheet links are not supported.");
    }
    const path = workbookPath(target);
    if (!isWorkbookXmlPath(path)) continue;
    sheets.set(sheet.getAttribute("name").trim().toLowerCase(), files.get(path));
  }
  for (const name of ["vehicles", "cases", "tasks"]) {
    if (!sheets.get(name)) throw new Error(`The Excel backup is missing its ${name} sheet.`);
  }
  return sheets;
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  const document = parseWorkbookXml(xml, "shared strings");
  return Array.from(document.getElementsByTagNameNS(XLSX_MAIN_NS, "si"), item =>
    Array.from(item.getElementsByTagNameNS(XLSX_MAIN_NS, "t"), text => text.textContent || "").join("")
  );
}

function excelColumnIndex(reference) {
  const letters = reference.match(/^[A-Z]+/i)?.[0].toUpperCase();
  if (!letters) throw new Error("The Excel worksheet contains a cell without a column reference.");
  return [...letters].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

function parseWorksheetRows(xml, sharedStrings) {
  const document = parseWorkbookXml(xml, "worksheet");
  const sheetData = document.getElementsByTagNameNS(XLSX_MAIN_NS, "sheetData")[0];
  if (!sheetData) throw new Error("An Excel worksheet is missing its sheet data.");
  return Array.from(sheetData.getElementsByTagNameNS(XLSX_MAIN_NS, "row"), rowElement => {
    const values = [];
    for (const cell of Array.from(rowElement.children).filter(element => element.localName === "c")) {
      const index = excelColumnIndex(cell.getAttribute("r"));
      const type = cell.getAttribute("t");
      let value = "";
      if (type === "inlineStr") {
        value = Array.from(cell.getElementsByTagNameNS(XLSX_MAIN_NS, "t"), text => text.textContent || "").join("");
      } else {
        const valueElement = cell.getElementsByTagNameNS(XLSX_MAIN_NS, "v")[0];
        value = valueElement?.textContent || "";
        if (type === "s") {
          const sharedIndex = Number(value);
          if (!Number.isInteger(sharedIndex) || sharedIndex < 0 || sharedIndex >= sharedStrings.length) {
            throw new Error("The Excel workbook contains an invalid shared string reference.");
          }
          value = sharedStrings[sharedIndex];
        } else if (type === "b") {
          value = value === "1" ? "TRUE" : "FALSE";
        }
      }
      values[index] = value;
    }
    return Array.from({ length: values.length }, (_, index) => values[index] ?? "");
  });
}

function excelTable(rows, sheetName) {
  if (!rows.length) throw new Error(`The ${sheetName} sheet is empty.`);
  const headers = rows[0].map(value => String(value ?? "").trim().toLowerCase());
  const records = rows.slice(1).filter(row => row.some(value => String(value ?? "").trim()));
  return { headers, records };
}

function excelTableColumn(table, label, optional = false) {
  const index = table.headers.indexOf(label.toLowerCase());
  if (index < 0 && !optional) throw new Error(`The Excel backup is missing the "${label}" column.`);
  return index;
}

function excelCell(row, index) {
  return index < 0 ? "" : String(row[index] ?? "");
}

function requiredExcelText(row, index, label) {
  const value = excelCell(row, index).trim();
  if (!value) throw new Error(`An Excel row is missing ${label}.`);
  return value;
}

function excelNumber(row, index, label, defaultValue) {
  const text = excelCell(row, index).trim().replace(/,/g, "");
  if (!text && defaultValue !== undefined) return defaultValue;
  const value = Number(text);
  if (!Number.isFinite(value)) throw new Error(`An Excel row has an invalid ${label}.`);
  return value;
}

function excelDate(row, index, label, includeTime = false) {
  const value = excelCell(row, index).trim();
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}(?:$|T|\s)/.test(value)) return value;
  const serial = Number(value);
  if (!Number.isFinite(serial) || serial < 1 || serial >= 2958466) {
    throw new Error(`An Excel row has an invalid ${label}.`);
  }
  const date = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
  if (Number.isNaN(date.getTime())) throw new Error(`An Excel row has an invalid ${label}.`);
  return date.toISOString().slice(0, includeTime ? 16 : 10);
}

async function parseExcelBackup(file) {
  const files = await readWorkbookXmlFiles(file);
  const sheets = workbookSheets(files);
  const sharedStrings = parseSharedStrings(files.get("xl/sharedStrings.xml"));
  const vehiclesTable = excelTable(parseWorksheetRows(sheets.get("vehicles"), sharedStrings), "Vehicles");
  const casesTable = excelTable(parseWorksheetRows(sheets.get("cases"), sharedStrings), "Cases");
  const tasksTable = excelTable(parseWorksheetRows(sheets.get("tasks"), sharedStrings), "Tasks");
  const technicalIssuesSheet = sheets.get("technical issues");
  const technicalIssuesTable = technicalIssuesSheet
    ? excelTable(parseWorksheetRows(technicalIssuesSheet, sharedStrings), "Technical Issues")
    : null;

  const vehicleColumns = {
    id: excelTableColumn(vehiclesTable, "Vehicle ID"),
    model: excelTableColumn(vehiclesTable, "Model"),
    identifier: excelTableColumn(vehiclesTable, "Plate / Identifier"),
    vin: excelTableColumn(vehiclesTable, "VIN"),
    issueTasks: excelTableColumn(vehiclesTable, "Technical Issue Tasks", true)
  };
  const caseColumns = {
    id: excelTableColumn(casesTable, "Case ID"),
    number: excelTableColumn(casesTable, "Case Number"),
    vehicleId: excelTableColumn(casesTable, "Vehicle ID"),
    mileage: excelTableColumn(casesTable, "Mileage (km)"),
    entryDate: excelTableColumn(casesTable, "Entry Date"),
    complaint: excelTableColumn(casesTable, "Complaint"),
    faultCodes: excelTableColumn(casesTable, "Fault Codes", true),
    problemTags: excelTableColumn(casesTable, "Technical Problems", true),
    status: excelTableColumn(casesTable, "Status"),
    deliveryDate: excelTableColumn(casesTable, "Delivery Date"),
    diagnosticConclusion: excelTableColumn(casesTable, "Diagnostic Conclusion", true),
    notes: excelTableColumn(casesTable, "Diagnostic Notes", true),
    cause: excelTableColumn(casesTable, "Cause Found", true),
    solution: excelTableColumn(casesTable, "Solution", true)
  };
  const taskColumns = {
    caseId: excelTableColumn(tasksTable, "Case ID", true),
    caseNumber: excelTableColumn(tasksTable, "Case Number", true),
    id: excelTableColumn(tasksTable, "Task ID"),
    name: excelTableColumn(tasksTable, "Task"),
    result: excelTableColumn(tasksTable, "Diagnosis Result", true),
    status: excelTableColumn(tasksTable, "Status"),
    completedAt: excelTableColumn(tasksTable, "Completed At")
  };
  if (taskColumns.caseId < 0 && taskColumns.caseNumber < 0) {
    throw new Error('The Tasks sheet needs a "Case ID" or "Case Number" column.');
  }

  const vehicles = vehiclesTable.records.map(row => ({
    id: requiredExcelText(row, vehicleColumns.id, "a vehicle ID"),
    model: requiredExcelText(row, vehicleColumns.model, "a vehicle model"),
    identifier: requiredExcelText(row, vehicleColumns.identifier, "a vehicle identifier"),
    vin: excelCell(row, vehicleColumns.vin).trim(),
    issueTasks: (() => {
      const text = excelCell(row, vehicleColumns.issueTasks).trim();
      if (!text) return {};
      try { return normalizeIssueTasks(JSON.parse(text)); } catch { return {}; }
    })()
  }));
  const vehicleIds = new Set();
  const vehicleIdentifiers = new Set();
  for (const vehicle of vehicles) {
    const normalizedIdentifier = vehicle.identifier.replace(/[\s-]+/g, "").toUpperCase();
    if (vehicleIds.has(vehicle.id)) throw new Error("The Excel backup contains duplicate vehicle IDs.");
    if (vehicleIdentifiers.has(normalizedIdentifier)) {
      throw new Error("The Excel backup contains duplicate vehicle identifiers.");
    }
    vehicleIds.add(vehicle.id);
    vehicleIdentifiers.add(normalizedIdentifier);
  }

  const cases = casesTable.records.map(row => {
    const number = excelNumber(row, caseColumns.number, "case number");
    const status = requiredExcelText(row, caseColumns.status, "a case status").toLowerCase();
    if (!Number.isInteger(number) || number < 1) throw new Error("The Excel backup contains an invalid case number.");
    if (status !== "open" && status !== "closed") throw new Error(`Unsupported case status: ${status}.`);
    const faultCodeText = excelCell(row, caseColumns.faultCodes);
    let problemTags = [];
    const problemText = excelCell(row, caseColumns.problemTags).trim();
    if (problemText) {
      try {
        problemTags = normalizeProblemTags(JSON.parse(problemText));
      } catch {
        problemTags = normalizeProblemTags(problemText.split(/\r?\n|;+/).map(name => name.trim()).filter(Boolean));
      }
    }
    return {
      id: requiredExcelText(row, caseColumns.id, "a case ID"),
      number,
      vehicleId: requiredExcelText(row, caseColumns.vehicleId, "a case vehicle ID"),
      mileage: excelNumber(row, caseColumns.mileage, "mileage", 0),
      entryDate: excelDate(row, caseColumns.entryDate, "entry date"),
      complaint: excelCell(row, caseColumns.complaint),
      status,
      deliveryDate: excelDate(row, caseColumns.deliveryDate, "delivery date"),
      faultCodes: faultCodeText.split(/[,\r\n;]+/).map(code => code.trim()).filter(Boolean),
      problemTags,
      diagnosticConclusion: excelCell(row, caseColumns.diagnosticConclusion),
      notes: excelCell(row, caseColumns.notes),
      cause: excelCell(row, caseColumns.cause),
      solution: excelCell(row, caseColumns.solution),
      tasks: []
    };
  });
  const caseIds = new Set();
  const caseNumbers = new Set();
  const casesById = new Map();
  const casesByNumber = new Map();
  for (const item of cases) {
    const numberKey = String(item.number);
    if (caseIds.has(item.id) || caseNumbers.has(numberKey)) {
      throw new Error("The Excel backup contains duplicate case IDs or numbers.");
    }
    if (!vehicleIds.has(item.vehicleId)) {
      throw new Error(`Case ${item.number} refers to a vehicle that is not in the Vehicles sheet.`);
    }
    caseIds.add(item.id);
    caseNumbers.add(numberKey);
    casesById.set(item.id, item);
    casesByNumber.set(numberKey, item);
  }

  for (const row of tasksTable.records) {
    let item;
    const caseId = taskColumns.caseId < 0 ? "" : excelCell(row, taskColumns.caseId).trim();
    if (caseId) {
      item = casesById.get(caseId);
    } else if (taskColumns.caseNumber >= 0) {
      const caseNumber = excelNumber(row, taskColumns.caseNumber, "task case number");
      item = casesByNumber.get(String(caseNumber));
    }
    if (!item) throw new Error("A task row refers to a case that is not in the Cases sheet.");
    const status = requiredExcelText(row, taskColumns.status, "a task status").trim().toLowerCase();
    if (status !== "completed" && status !== "pending") {
      throw new Error(`Unsupported diagnosis task status: ${status}.`);
    }
    item.tasks.push({
      id: excelTaskId(requiredExcelText(row, taskColumns.id, "a task ID")),
      name: requiredExcelText(row, taskColumns.name, "a diagnosis task"),
      result: excelCell(row, taskColumns.result),
      done: status === "completed",
      completedAt: excelDate(row, taskColumns.completedAt, "task completion date", true)
    });
  }
  for (const item of cases) {
    const taskIds = new Set();
    for (const task of item.tasks) {
      const id = String(task.id);
      if (taskIds.has(id)) throw new Error(`Case ${item.number} contains duplicate diagnosis task IDs.`);
      taskIds.add(id);
    }
  }
  let technicalIssues = [];
  if (technicalIssuesTable) {
    const idColumn = excelTableColumn(technicalIssuesTable, "Issue ID");
    const nameColumn = excelTableColumn(technicalIssuesTable, "Issue Name");
    const descriptionColumn = excelTableColumn(technicalIssuesTable, "Description", true);
    const tasksColumn = excelTableColumn(technicalIssuesTable, "Tasks", true);
    technicalIssues = technicalIssuesTable.records.map(row => {
      const name = requiredExcelText(row, nameColumn, "a technical issue name");
      let tasks = [];
      const tasksText = excelCell(row, tasksColumn).trim();
      if (tasksText) {
        try { tasks = normalizeIssueTasks({ tasks: JSON.parse(tasksText) }).tasks || []; } catch { tasks = []; }
      }
      return {
        id: excelCell(row, idColumn).trim() || `ti-${Date.now()}-${name}`,
        name,
        description: excelCell(row, descriptionColumn).trim(),
        tasks
      };
    });
  }
  return { vehicles, cases, technicalIssues };
}

function excelTaskId(value) {
  const number = Number(value);
  return value.trim() && Number.isSafeInteger(number) && String(number) === value.trim() ? number : value.trim();
}

function applyImportedStore(imported) {
  store = {
    vehicles: imported.vehicles,
    technicalIssues: normalizeTechnicalIssues(imported.technicalIssues),
    cases: imported.cases.map(item => ({
      ...item,
      faultCodes: normalizeFaultCodes(item.faultCodes),
      tasks: (item.tasks || []).map(task => ({ ...task, result: task.result || "" }))
    }))
  };
  if (selectedVehicleId && !getVehicle(selectedVehicleId)) selectedVehicleId = null;
  document.getElementById("allCasesButton").hidden = !selectedVehicleId;
  if (activeCaseId && !getActiveCase()) {
    activeCaseId = null;
    showView("cases");
  }
  const vehicle = selectedVehicleId ? getVehicle(selectedVehicleId) : null;
  document.getElementById("casesHeading").textContent = vehicle ? `Cases — ${vehicle.model}` : "Cases";
  saveStore();
  renderCases();
  renderVehicles();
  if (activeCaseId) renderDetail();
}

function importSuccessMessage(source) {
  if (supabaseReady) return `${source} imported; syncing to the shared garage`;
  if (lanSyncEnabled) return `${source} imported; syncing to the LAN server`;
  if (sharedReady) return `${source} imported; syncing to the shared sheet`;
  return `${source} imported into this browser`;
}

document.getElementById("caseSearch").addEventListener("input", renderCases);
document.getElementById("excelImportButton").addEventListener("click", () =>
  document.getElementById("excelImportFile").click());
document.getElementById("excelImportFile").addEventListener("change", async event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  try {
    const imported = await parseExcelBackup(file);
    const confirmation = supabaseReady
      ? "Importing this Excel backup replaces all shared garage data for every user. Continue?"
      : "Importing this Excel backup replaces the data currently open in this app. Continue?";
    if (!window.confirm(confirmation)) return;
    applyImportedStore(imported);
    showToast(importSuccessMessage("Excel data"));
  } catch (error) {
    showToast(`Could not import Excel: ${error.message}`);
  }
});
document.getElementById("excelBackupButton").addEventListener("click", () => {
  const url = URL.createObjectURL(createBackupWorkbook());
  const link = document.createElement("a");
  link.href = url;
  link.download = `garage-workshop-backup-${new Date().toISOString().slice(0, 10)}.xlsx`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("Excel backup downloaded");
});
document.getElementById("allCasesButton").addEventListener("click", () => {
  selectedVehicleId = null;
  document.getElementById("casesHeading").textContent = "Cases";
  document.getElementById("allCasesButton").hidden = true;
  document.getElementById("caseSearch").value = "";
  renderCases();
});
document.getElementById("casesTable").addEventListener("click", event => {
  const deleteButton = event.target.closest(".delete-case-button");
  if (deleteButton) {
    deleteCase(deleteButton.dataset.id);
    return;
  }
  const row = event.target.closest(".case-row");
  if (row) openCase(row.dataset.id);
});
document.getElementById("casesTable").addEventListener("keydown", event => {
  if (event.key !== "Enter") return;
  if (event.target.closest(".delete-case-button")) return;
  const row = event.target.closest(".case-row");
  if (row) openCase(row.dataset.id);
});

document.querySelectorAll(".nav-link").forEach(button => button.addEventListener("click", () => {
  showView(button.dataset.view);
  if (button.dataset.view === "cases") {
    if (selectedVehicleId) {
      selectedVehicleId = null;
      document.getElementById("casesHeading").textContent = "Cases";
      document.getElementById("allCasesButton").hidden = true;
      document.getElementById("caseSearch").value = "";
    }
    renderCases();
  }
  if (button.dataset.view === "vehicles") renderVehicles();
  if (button.dataset.view === "issues") renderTechnicalIssues();
}));
function openTechnicalIssue(name) {
  const issue = ensureTechnicalIssue(name);
  saveStore();
  activeTechnicalIssueKey = technicalIssueKey(issue.name);
  renderIssueDetail(issue);
  showView("issueDetail");
}

function getIssueVehicles(issueName) {
  const key = technicalIssueKey(issueName);
  const vehicleMap = new Map();
  store.cases.forEach(item => {
    item.problemTags = normalizeProblemTags(item.problemTags);
    if (!item.problemTags.some(tag => technicalIssueKey(tag.name) === key)) return;
    const vehicle = getVehicle(item.vehicleId);
    if (vehicle) vehicleMap.set(vehicle.id, vehicle);
  });
  return Array.from(vehicleMap.values());
}

function renderIssueDetail(issue = getTechnicalIssueByKey(activeTechnicalIssueKey)) {
  if (!issue) return;
  document.getElementById("issueDetailTitle").textContent = issue.name;
  document.getElementById("issueDetailDescription").textContent =
    issue.description || "No problem description recorded";
  document.getElementById("issueDetailVehicles").innerHTML =
    getIssueVehicles(issue.name).map(vehicle => `
      <div class="issue-detail-vehicle">
        <strong>${escapeHtml(vehicle.model)}</strong>
        <span>VIN: ${escapeHtml(vehicle.vin || vehicle.identifier || "—")}</span>
      </div>`).join("") || `<span class="issue-task-result">No vehicles linked.</span>`;
  document.getElementById("issueDetailTaskList").innerHTML =
    (issue.tasks || []).map(task => `
      <div class="task-row issue-detail-task ${task.done ? "done" : ""}" data-id="${escapeHtml(task.id)}">
        <button class="task-check" type="button" aria-label="${task.done ? "Mark incomplete" : "Mark complete"}">${task.done ? "✓" : ""}</button>
        <div class="task-copy">
          <span class="task-name">${escapeHtml(task.name)}</span>
          <span class="task-result"><strong>Result:</strong> ${escapeHtml(task.result || "Not recorded")}</span>
        </div>
        <span class="task-time">${task.done ? formatDate(task.completedAt, true) : "Pending"}</span>
        <button class="issue-task-edit" type="button">Edit</button>
        <button class="issue-task-remove" type="button" aria-label="Remove task">×</button>
      </div>`).join("") || `<div class="issue-task-result">No technical issue tasks yet.</div>`;
}

function getTechnicalIssueByKey(key) {
  store.technicalIssues = normalizeTechnicalIssues(store.technicalIssues);
  return store.technicalIssues.find(issue => technicalIssueKey(issue.name) === key);
}

function openIssueTaskDialog(task = null) {
  editingIssueTaskId = task ? String(task.id) : null;
  document.getElementById("issueTaskDialogTitle").textContent = task ? "Edit technical issue task" : "Add technical issue task";
  document.getElementById("saveIssueTaskButton").textContent = task ? "Save task" : "Add task";
  document.getElementById("issueTaskNameInput").value = task?.name || "";
  document.getElementById("issueTaskResultInput").value = task?.result || "";
  document.getElementById("issueTaskDialog").showModal();
}
document.getElementById("issueSearch").addEventListener("input", renderTechnicalIssues);
document.getElementById("issuesList").addEventListener("click", event => {
  const deleteButton = event.target.closest(".delete-technical-issue-button");
  if (deleteButton) {
    deleteTechnicalIssue(deleteButton.dataset.issueName);
    return;
  }
  const openButton = event.target.closest(".issue-open-button");
  if (openButton) {
    openTechnicalIssue(openButton.dataset.issueName);
    return;
  }
  const row = event.target.closest(".technical-issue-row");
  if (row) openTechnicalIssue(row.dataset.issueName);
});
document.getElementById("issuesList").addEventListener("keydown", event => {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.target.closest("button")) return;
  const row = event.target.closest(".technical-issue-row");
  if (row) openTechnicalIssue(row.dataset.issueName);
});
document.getElementById("backToIssues").addEventListener("click", () => {
  showView("issues");
  renderTechnicalIssues();
});
document.getElementById("addIssueTaskButton").addEventListener("click", () => openIssueTaskDialog());
document.getElementById("issueTaskForm").addEventListener("submit", event => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const name = document.getElementById("issueTaskNameInput").value.trim();
  if (!name) return;
  const issue = getTechnicalIssueByKey(activeTechnicalIssueKey);
  if (!issue) return;
  issue.tasks = Array.isArray(issue.tasks) ? issue.tasks : [];
  const result = document.getElementById("issueTaskResultInput").value.trim();
  const isEditing = editingIssueTaskId !== null;
  if (isEditing) {
    const task = issue.tasks.find(entry => String(entry.id) === editingIssueTaskId);
    if (!task) return;
    task.name = name;
    task.result = result;
  } else {
    issue.tasks.push({ id: `it-${Date.now()}`, name, result, done: false, completedAt: "" });
  }
  saveStore();
  renderIssueDetail(issue);
  document.getElementById("issueTaskDialog").close();
  editingIssueTaskId = null;
  showToast(isEditing ? "Technical issue task updated" : "Technical issue task added");
});
document.getElementById("issueDetailTaskList").addEventListener("click", event => {
  const row = event.target.closest(".issue-detail-task");
  if (!row) return;
  const issue = getTechnicalIssueByKey(activeTechnicalIssueKey);
  if (!issue) return;
  const task = (issue.tasks || []).find(entry => String(entry.id) === row.dataset.id);
  if (!task) return;
  if (event.target.closest(".issue-task-edit")) {
    openIssueTaskDialog(task);
  } else if (event.target.closest(".issue-task-remove")) {
    if (!window.confirm(`Remove task "${task.name}"?`)) return;
    issue.tasks = issue.tasks.filter(entry => String(entry.id) !== row.dataset.id);
    saveStore();
    renderIssueDetail(issue);
  } else if (event.target.closest(".task-check")) {
    task.done = !task.done;
    task.completedAt = task.done ? new Date().toISOString() : "";
    saveStore();
    renderIssueDetail(issue);
  }
});
document.getElementById("vehiclesList").addEventListener("click", event => {
  const deleteButton = event.target.closest(".delete-vehicle-button");
  if (deleteButton) {
    deleteVehicle(deleteButton.dataset.id);
    return;
  }
  const row = event.target.closest(".vehicle-row");
  if (row) openVehicleCases(row.dataset.id);
});
document.getElementById("vehiclesList").addEventListener("keydown", event => {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.target.closest(".delete-vehicle-button")) return;
  const row = event.target.closest(".vehicle-row");
  if (row) openVehicleCases(row.dataset.id);
});
document.getElementById("backToCases").addEventListener("click", () => showView("cases"));
document.querySelector(".brand").addEventListener("click", event => {
  event.preventDefault();
  showView("issues");
  renderTechnicalIssues();
});

document.getElementById("newVehicleButton").addEventListener("click", () => {
  document.getElementById("vehicleModelInput").value = "";
  document.getElementById("vehicleIdentifierInput").value = "";
  document.getElementById("vehicleReuseMessage").hidden = true;
  document.getElementById("vehicleDialog").showModal();
});
document.getElementById("vehiclesNewVehicleButton").addEventListener("click", () =>
  document.getElementById("newVehicleButton").click());

document.getElementById("vehicleForm").addEventListener("submit", event => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const model = document.getElementById("vehicleModelInput").value.trim();
  const identifier = document.getElementById("vehicleIdentifierInput").value.trim();
  const existing = store.vehicles.find(vehicle => normalize(vehicle.identifier) === normalize(identifier));
  if (existing) {
    showToast("Vehicle already exists; reusing it");
  } else {
    store.vehicles.push({ id: `v-${Date.now()}`, model, identifier, vin: "" });
    showToast("Vehicle added");
  }
  saveStore();
  renderVehicles();
  renderCases();
  document.getElementById("vehicleDialog").close();
});

function openNewCaseDialog() {
  populateVehicleSelect();
  renderTechnicalIssueOptions();
  document.getElementById("newCaseMileage").value = "";
  document.getElementById("newCaseComplaint").value = "";
  document.getElementById("newCaseProblemName").value = "";
  document.getElementById("newCaseProblemDescription").value = "";
  document.getElementById("newCaseDialog").showModal();
}
document.getElementById("newCaseButton").addEventListener("click", openNewCaseDialog);
document.getElementById("newCaseForm").addEventListener("submit", event => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  if (!store.vehicles.length) return;
  const nextNumber = Math.max(1047, ...store.cases.map(item => item.number)) + 1;
  const problemName = document.getElementById("newCaseProblemName").value.trim();
  const problemDescription = document.getElementById("newCaseProblemDescription").value.trim();
  if (problemName) ensureTechnicalIssue(problemName, problemDescription);
  const item = {
    id: `c-${nextNumber}`, number: nextNumber,
    vehicleId: document.getElementById("newCaseVehicle").value,
    mileage: Number(document.getElementById("newCaseMileage").value),
    entryDate: new Date().toISOString().slice(0, 10),
    complaint: document.getElementById("newCaseComplaint").value.trim(), faultCodes: [],
    problemTags: problemName ? [{ id: `p-${Date.now()}`, name: problemName, description: problemDescription }] : [],
    status: "open", deliveryDate: "", diagnosticConclusion: "", notes: "", cause: "", solution: "", tasks: []
  };
  store.cases.push(item);
  saveStore();
  renderTechnicalIssueOptions();
  document.getElementById("newCaseDialog").close();
  openCase(item.id);
  showToast("Case opened");
});

function openEntryDialog() {
  const item = getActiveCase();
  if (!item) return;
  const vehicle = getVehicle(item.vehicleId);
  document.getElementById("modelInput").value = vehicle?.model || "";
  document.getElementById("plateInput").value = vehicle?.identifier || "";
  document.getElementById("vinInput").value = vehicle?.vin || "";
  document.getElementById("mileageInput").value = item.mileage || "";
  document.getElementById("entryDateInput").value = item.entryDate;
  document.getElementById("complaintInput").value = item.complaint;
  document.getElementById("entryDialog").showModal();
}
document.getElementById("editEntryButton").addEventListener("click", openEntryDialog);
document.getElementById("editVehicleButton").addEventListener("click", openEntryDialog);
document.getElementById("entryForm").addEventListener("submit", event => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const item = getActiveCase();
  const vehicle = getVehicle(item.vehicleId);
  vehicle.model = document.getElementById("modelInput").value.trim();
  vehicle.identifier = document.getElementById("plateInput").value.trim();
  vehicle.vin = document.getElementById("vinInput").value.trim();
  item.mileage = Number(document.getElementById("mileageInput").value);
  item.entryDate = document.getElementById("entryDateInput").value;
  item.complaint = document.getElementById("complaintInput").value.trim();
  saveStore();
  renderDetail();
  renderCases();
  renderVehicles();
  document.getElementById("entryDialog").close();
  showToast("Case details saved");
});

document.getElementById("taskList").addEventListener("click", event => {
  const row = event.target.closest(".task-row");
  if (!row) return;
  const item = getActiveCase();
  const task = item.tasks.find(task => String(task.id) === row.dataset.id);
  if (event.target.closest(".task-edit")) {
    if (task) openTaskDialog(task);
    return;
  }
  if (event.target.closest(".task-remove")) {
    if (!task || !window.confirm(`Delete task "${task.name}"? This cannot be undone.`)) return;
    item.tasks = item.tasks.filter(task => String(task.id) !== row.dataset.id);
  }
  else if (task && event.target.closest(".task-check")) {
    task.done = !task.done;
    task.completedAt = task.done ? new Date().toISOString() : "";
  }
  saveStore(); renderTasks(); renderCases();
});
document.getElementById("faultCodeInput").addEventListener("keydown", event => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  addFaultCode(event.currentTarget);
});
document.getElementById("faultCodeList").addEventListener("click", event => {
  const button = event.target.closest(".fault-code-remove");
  if (!button) return;
  const item = getActiveCase();
  const index = Number(button.dataset.index);
  if (!item || !Number.isInteger(index)) return;
  item.faultCodes = normalizeFaultCodes(item.faultCodes);
  if (index < 0 || index >= item.faultCodes.length) return;
  item.faultCodes.splice(index, 1);
  saveStore();
  renderFaultCodes(item);
  document.getElementById("faultCodeInput").focus();
});
document.getElementById("addProblemButton").addEventListener("click", () => openProblemDialog());
document.getElementById("addTechnicalIssueButton").addEventListener("click", () =>
  openProblemDialog(null, true));
document.getElementById("problemList").addEventListener("click", event => {
  const chip = event.target.closest(".problem-chip");
  if (!chip) return;
  const item = getActiveCase();
  if (!item) return;
  item.problemTags = normalizeProblemTags(item.problemTags);
  const tag = item.problemTags.find(entry => String(entry.id) === chip.dataset.id);
  if (!tag) return;
  if (event.target.closest(".problem-edit")) {
    openProblemDialog(tag);
    return;
  }
  if (event.target.closest(".problem-remove")) {
    if (!window.confirm(`Remove technical problem "${tag.name}" from this case?`)) return;
    item.problemTags = item.problemTags.filter(entry => String(entry.id) !== chip.dataset.id);
    saveStore();
    renderProblems(item);
    renderTechnicalIssues();
  }
});
function openProblemDialog(tag = null, standalone = false) {
  editingProblemId = tag ? String(tag.id) : null;
  standaloneTechnicalIssueDialog = standalone;
  renderTechnicalIssueOptions();
  document.getElementById("problemDialogTitle").textContent = tag ? "Edit problem" : "Add problem";
  document.getElementById("saveProblemButton").textContent = tag ? "Save problem" : "Add problem";
  document.getElementById("problemNameInput").value = tag?.name || "";
  document.getElementById("problemDescriptionInput").value = tag?.description || "";
  document.getElementById("problemDialog").showModal();
}
document.getElementById("problemForm").addEventListener("submit", event => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const name = document.getElementById("problemNameInput").value.trim();
  if (!name) return;
  const description = document.getElementById("problemDescriptionInput").value.trim();
  if (standaloneTechnicalIssueDialog) {
    if (getTechnicalIssue(name)) {
      showToast("Technical issue already exists");
      return;
    }
    ensureTechnicalIssue(name, description);
    saveStore();
    renderTechnicalIssues();
    document.getElementById("problemDialog").close();
    standaloneTechnicalIssueDialog = false;
    showToast("Technical issue added");
    return;
  }
  const item = getActiveCase();
  if (!item) return;
  const isEditing = editingProblemId !== null;
  item.problemTags = normalizeProblemTags(item.problemTags);
  if (isEditing) {
    const tag = item.problemTags.find(entry => String(entry.id) === editingProblemId);
    if (!tag) return;
    tag.name = name;
    tag.description = description;
  } else {
    item.problemTags.push({ id: `p-${Date.now()}`, name, description });
  }
  ensureTechnicalIssue(name, description);
  saveStore();
  renderProblems(item);
  renderTechnicalIssues();
  document.getElementById("problemDialog").close();
  editingProblemId = null;
  standaloneTechnicalIssueDialog = false;
  showToast(isEditing ? "Problem updated" : "Problem added");
});
document.getElementById("addTaskButton").addEventListener("click", () => openTaskDialog());
document.getElementById("taskNameInput").addEventListener("keydown", event => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  document.getElementById("taskForm").requestSubmit(document.getElementById("saveTaskButton"));
});
document.getElementById("taskForm").addEventListener("submit", event => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const name = document.getElementById("taskNameInput").value.trim();
  if (!name) return;
  const item = getActiveCase();
  const result = document.getElementById("taskResultInput").value.trim();
  const isEditing = editingTaskId !== null;
  if (isEditing) {
    const task = item.tasks.find(task => String(task.id) === String(editingTaskId));
    if (!task) {
      showToast("Task no longer exists");
      return;
    }
    task.name = name;
    task.result = result;
  } else {
    item.tasks.push({ id: Date.now(), name, result, done: false, completedAt: "" });
  }
  saveStore(); renderTasks(); renderCases();
  document.getElementById("taskDialog").close();
  editingTaskId = null;
  showToast(isEditing ? "Task updated" : "Task added");
});

document.getElementById("diagnosticConclusion").addEventListener("change", event => {
  const item = getActiveCase();
  item.diagnosticConclusion = event.target.value;
  item.notes = "";
  item.cause = "";
  item.solution = "";
  saveStore();
});

document.getElementById("closeButton").addEventListener("click", () => {
  const item = getActiveCase();
  if (!item || item.status === "closed") return;
  document.getElementById("deliveryDateInput").value = new Date().toISOString().slice(0, 10);
  document.getElementById("closeDialog").showModal();
});
document.getElementById("closeForm").addEventListener("submit", event => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const item = getActiveCase();
  item.status = "closed";
  item.deliveryDate = document.getElementById("deliveryDateInput").value;
  saveStore(); renderDetail(); renderCases();
  document.getElementById("closeDialog").close();
  showToast("Vehicle delivered and case closed");
});

document.getElementById("exportButton").addEventListener("click", () => {
  const item = getActiveCase();
  const vehicle = getVehicle(item.vehicleId);
  const text = [
    "GARAGE - VEHICLE CASE RECORD", "================================",
    `Case: #${item.number}`, `Status: ${item.status === "closed" ? "Closed" : "Open"}`,
    `Model: ${vehicle.model}`, `VIN: ${vehicle.identifier}`,
    `Mileage: ${Number(item.mileage || 0).toLocaleString("en-US")} km`,
    `Entry date: ${formatDate(item.entryDate)}`, "", "CUSTOMER COMPLAINT", item.complaint,
    "", "FAULT CODES", normalizeFaultCodes(item.faultCodes).join("\n") || "Not recorded",
    "", "TECHNICAL PROBLEMS", normalizeProblemTags(item.problemTags).map(tag =>
      tag.description ? `${tag.name}: ${tag.description}` : tag.name
    ).join("\n") || "Not recorded",
    "", "DIAGNOSIS TASKS",
    ...item.tasks.map(task => `- [${task.done ? "x" : " "}] ${task.name} - Result: ${task.result || "Not recorded"}${task.done ? ` - ${formatDate(task.completedAt, true)}` : ""}`),
    "", "DIAGNOSTIC CONCLUSION", diagnosticConclusionFor(item) || "Not recorded",
    "", `Delivery date: ${item.deliveryDate ? formatDate(item.deliveryDate) : "Not delivered"}`
  ].join("\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `case-${item.number}-${vehicle.identifier.replace(/[^a-z0-9]+/gi, "-")}.txt`;
  link.click();
  URL.revokeObjectURL(url);
});

document.getElementById("themeToggle").addEventListener("click", () =>
  document.body.classList.toggle("dark"));

const UI_TRANSLATIONS = {
  fr: {
    "Garage home": "Accueil du garage", "Workshop records": "Dossiers de l’atelier",
    "Primary navigation": "Navigation principale", "Cases": "Dossiers", "Vehicles": "Véhicules",
    "Technical issues": "Problèmes techniques", "Local only": "Local uniquement",
    "Toggle theme": "Changer le thème", "Sign out": "Déconnexion", "Account": "Compte",
    "WORKSHOP": "ATELIER", "All cases": "Tous les dossiers", "↑ Import Excel": "↑ Importer Excel",
    "↓ Excel backup": "↓ Sauvegarde Excel", "+ New vehicle": "+ Nouveau véhicule",
    "+ New case": "+ Nouveau dossier", "Search model, plate or complaint": "Rechercher modèle, immatriculation ou plainte",
    "Vehicle": "Véhicule", "Vehicles": "Véhicules", "VIN": "VIN", "Complaint": "Plainte", "Entry date": "Date d’entrée",
    "Tasks": "Tâches", "Status": "Statut", "Actions": "Actions",
    "No cases match your search.": "Aucun dossier ne correspond à votre recherche.",
    "Open cases": "Dossiers ouverts", "No vehicles yet.": "Aucun véhicule pour le moment.",
    "WORKSHOP KNOWLEDGE": "BASE DE CONNAISSANCES", "Technical issues": "Problèmes techniques",
    "Technical problem": "Problème technique",
    "Remaining tasks": "Tâches restantes",
    "Search issue, vehicle or VIN": "Rechercher un problème, un véhicule ou un VIN",
    "No technical issues recorded.": "Aucun problème technique enregistré.",
    "SHARED TECHNICAL ISSUE": "PROBLÈME TECHNIQUE PARTAGÉ", "Technical issue": "Problème technique",
    "← Technical issues": "← Problèmes techniques", "Technical issue tasks": "Tâches du problème technique",
    "Linked vehicles": "Véhicules associés", "Open issue": "Ouvrir le problème",
    "Delete technical issue": "Supprimer le problème technique",
    "Deleting this issue also removes its tag from all linked cases and deletes its shared tasks. Continue?": "La suppression retire aussi son étiquette de tous les dossiers associés et supprime ses tâches partagées. Continuer ?",
    "Technical issue deleted": "Problème technique supprimé",
    "Technical issue added": "Problème technique ajouté",
    "Technical issue already exists": "Ce problème technique existe déjà",
    "No problem description recorded": "Aucune description du problème",
    "No tasks recorded for this issue yet.": "Aucune tâche enregistrée pour ce problème.",
    "REPAIR ORDER": "ORDRE DE RÉPARATION", "In diagnosis": "En diagnostic",
    "↓ Export .txt": "↓ Exporter .txt", "Close case": "Clôturer le dossier",
    "Case closed": "Dossier clôturé", "Customer complaint": "Plainte du client", "Edit": "Modifier",
    "Fault codes": "Codes défaut", "Add a fault code and press Enter": "Ajouter un code défaut puis appuyer sur Entrée",
    "Technical problems": "Problèmes techniques", "+ Add problem": "+ Ajouter un problème",
    "Diagnosis tasks": "Tâches de diagnostic", "+ Add task": "+ Ajouter une tâche",
    "Findings & conclusion": "Constatations et conclusion", "Diagnostic conclusion": "Conclusion du diagnostic",
    "Record the diagnostic findings and conclusion": "Saisir les constatations et la conclusion du diagnostic",
    "Vehicle details": "Détails du véhicule", "Model": "Modèle", "Plate": "Immatriculation",
    "Mileage": "Kilométrage", "Edit vehicle": "Modifier le véhicule", "Case timeline": "Chronologie du dossier",
    "CASE DETAILS": "DÉTAILS DU DOSSIER", "Vehicle & complaint": "Véhicule et plainte",
    "Close": "Fermer", "Car model": "Modèle du véhicule", "Customer complaint, in their own words": "Plainte du client, avec ses propres mots",
    "Cancel": "Annuler", "Save details": "Enregistrer les détails", "SUPABASE ACCOUNT": "COMPTE SUPABASE",
    "Sign in to Garage Workshop": "Se connecter à Garage Workshop",
    "Sign in with an authorized account to access shared records.": "Connectez-vous avec un compte autorisé pour accéder aux dossiers partagés.",
    "Email": "E-mail", "Password": "Mot de passe", "Create account": "Créer un compte",
    "Sign in": "Se connecter", "VEHICLE": "VÉHICULE", "New vehicle": "Nouveau véhicule",
    "Soueast or Exeed model": "Modèle Soueast ou Exeed", "Add vehicle": "Ajouter le véhicule",
    "New case": "Nouveau dossier", "Mileage (optional)": "Kilométrage (facultatif)",
    "Describe the problem in the customer's words": "Décrivez le problème avec les mots du client",
    "Technical problem tag (optional)": "Étiquette de problème technique (facultatif)",
    "Problem description (optional)": "Description du problème (facultatif)",
    "Choose or create a technical issue": "Choisissez ou créez un problème technique",
    "Choose an existing issue from suggestions, or type a new name to create one.": "Choisissez un problème existant dans les suggestions ou saisissez un nouveau nom pour le créer.",
    "e.g. Bluetooth microphone": "ex. microphone Bluetooth", "Describe the technical issue": "Décrivez le problème technique",
    "Open case": "Ouvrir le dossier", "DIAGNOSIS": "DIAGNOSTIC", "Add task": "Ajouter une tâche",
    "Diagnosis result": "Résultat du diagnostic", "Record the findings or outcome for this task": "Saisir les constatations ou le résultat de cette tâche",
    "Save task": "Enregistrer la tâche", "TECHNICAL ISSUE": "PROBLÈME TECHNIQUE",
    "Add problem": "Ajouter un problème", "Edit problem": "Modifier le problème", "Tag name": "Nom de l’étiquette",
    "Problem description": "Description du problème", "Save problem": "Enregistrer le problème",
    "TECHNICAL ISSUE TASK": "TÂCHE DU PROBLÈME TECHNIQUE", "Edit technical issue task": "Modifier la tâche technique",
    "Result / notes": "Résultat / notes", "Record the result or findings": "Saisir le résultat ou les constatations",
    "FINAL STEP": "DERNIÈRE ÉTAPE", "Deliver vehicle": "Restituer le véhicule", "Delivery date": "Date de restitution",
    "Closing this case will add it to vehicle history and mark the repair order as delivered.": "La clôture ajoutera ce dossier à l’historique du véhicule et indiquera que le véhicule a été restitué.",
    "Confirm delivery": "Confirmer la restitution", "Unknown vehicle": "Véhicule inconnu", "Not recorded": "Non renseigné",
    "Result:": "Résultat :", "Pending": "En attente", "Done": "Terminé", "Mark incomplete": "Marquer comme inachevé",
    "Mark complete": "Marquer comme terminé", "Edit task": "Modifier la tâche",
    "Remove fault code": "Supprimer le code défaut", "Remove technical problem": "Supprimer le problème technique",
    "Current stage": "Étape actuelle", "Case opened": "Dossier ouvert", "Diagnosis started": "Diagnostic commencé",
    "Vehicle delivered": "Véhicule restitué", "Closed · Delivered": "Clôturé · Restitué", "Open": "Ouvert", "Closed": "Clôturé",
    "Sync error": "Erreur de synchronisation", "Shared · synced": "Partagé · synchronisé",
    "Connecting…": "Connexion…", "Syncing…": "Synchronisation…", "Connected": "Connecté",
    "Disconnected": "Déconnecté", "Update waiting": "Mise à jour en attente", "Signed out": "Déconnecté",
    "Sign in required": "Connexion requise", "Access not authorized": "Accès non autorisé",
    "Supabase sync error": "Erreur de synchronisation Supabase", "Supabase not configured": "Supabase non configuré",
    "Saved · Realtime reconnecting": "Enregistré · reconnexion temps réel",
    "Shared records updated": "Dossiers partagés mis à jour", "Shared data updated": "Données partagées mises à jour",
    "Loaded the latest shared data": "Dernières données partagées chargées",
    "Loaded the latest shared records": "Derniers dossiers partagés chargés",
    "Previous local records were preserved in this browser.": "Les anciens dossiers locaux ont été conservés dans ce navigateur.",
    "Fault code already added": "Ce code défaut a déjà été ajouté", "Vehicle already exists; reusing it": "Ce véhicule existe déjà ; il sera réutilisé",
    "Vehicle added": "Véhicule ajouté", "Case details saved": "Détails du dossier enregistrés",
    "Problem added": "Problème ajouté", "Problem updated": "Problème mis à jour",
    "Technical issue task added": "Tâche du problème technique ajoutée",
    "Technical issue task updated": "Tâche du problème technique mise à jour",
    "Task no longer exists": "Cette tâche n’existe plus", "Task updated": "Tâche mise à jour",
    "Task added": "Tâche ajoutée", "Vehicle delivered and case closed": "Véhicule restitué et dossier clôturé",
    "Excel backup downloaded": "Sauvegarde Excel téléchargée", "Could not import Excel:": "Impossible d’importer Excel :",
    "Language": "Langue", "Change language": "Changer de langue", "English": "Anglais",
    "Français": "Français", "العربية": "Arabe", "Search": "Rechercher",
    "case": "dossier", "cases": "dossiers", "issue": "problème", "issues": "problèmes",
    "vehicle": "véhicule", "vehicles": "véhicules"
  },
  ar: {
    "Garage home": "الصفحة الرئيسية للمرآب", "Workshop records": "سجلات الورشة",
    "Primary navigation": "التنقل الرئيسي", "Cases": "الحالات", "Vehicles": "المركبات",
    "Technical issues": "المشكلات التقنية", "Local only": "محلي فقط", "Toggle theme": "تغيير السمة",
    "Sign out": "تسجيل الخروج", "Account": "الحساب", "WORKSHOP": "الورشة",
    "All cases": "كل الحالات", "↑ Import Excel": "↑ استيراد Excel", "↓ Excel backup": "↓ نسخة Excel احتياطية",
    "+ New vehicle": "+ مركبة جديدة", "+ New case": "+ حالة جديدة",
    "Search model, plate or complaint": "ابحث عن الطراز أو اللوحة أو الشكوى",
    "Vehicle": "المركبة", "Vehicles": "المركبات", "VIN": "رقم الهيكل", "Complaint": "الشكوى", "Entry date": "تاريخ الدخول",
    "Tasks": "المهام", "Status": "الحالة", "Actions": "الإجراءات",
    "No cases match your search.": "لا توجد حالات تطابق البحث.", "Open cases": "الحالات المفتوحة",
    "No vehicles yet.": "لا توجد مركبات بعد.", "WORKSHOP KNOWLEDGE": "قاعدة معارف الورشة",
    "Technical problem": "المشكلة التقنية",
    "Remaining tasks": "المهام المتبقية",
    "Search issue, vehicle or VIN": "ابحث عن المشكلة أو المركبة أو رقم الهيكل",
    "No technical issues recorded.": "لا توجد مشكلات تقنية مسجلة.",
    "SHARED TECHNICAL ISSUE": "مشكلة تقنية مشتركة", "Technical issue": "مشكلة تقنية",
    "← Technical issues": "← المشكلات التقنية", "Technical issue tasks": "مهام المشكلة التقنية",
    "Linked vehicles": "المركبات المرتبطة", "Open issue": "فتح المشكلة",
    "Delete technical issue": "حذف المشكلة التقنية",
    "Deleting this issue also removes its tag from all linked cases and deletes its shared tasks. Continue?": "سيؤدي حذف هذه المشكلة أيضًا إلى إزالة وسمها من جميع الحالات المرتبطة وحذف مهامها المشتركة. هل تريد المتابعة؟",
    "Technical issue deleted": "تم حذف المشكلة التقنية",
    "Technical issue added": "تمت إضافة المشكلة التقنية",
    "Technical issue already exists": "هذه المشكلة التقنية موجودة بالفعل",
    "No problem description recorded": "لا يوجد وصف مسجل للمشكلة",
    "No tasks recorded for this issue yet.": "لا توجد مهام مسجلة لهذه المشكلة بعد.",
    "REPAIR ORDER": "أمر الإصلاح", "In diagnosis": "قيد التشخيص", "↓ Export .txt": "↓ تصدير .txt",
    "Close case": "إغلاق الحالة", "Case closed": "الحالة مغلقة", "Customer complaint": "شكوى العميل",
    "Edit": "تعديل", "Fault codes": "رموز الأعطال", "Add a fault code and press Enter": "أضف رمز عطل واضغط Enter",
    "Technical problems": "المشكلات التقنية", "+ Add problem": "+ إضافة مشكلة",
    "Diagnosis tasks": "مهام التشخيص", "+ Add task": "+ إضافة مهمة",
    "Findings & conclusion": "النتائج والخلاصة", "Diagnostic conclusion": "خلاصة التشخيص",
    "Record the diagnostic findings and conclusion": "سجل نتائج التشخيص والخلاصة",
    "Vehicle details": "تفاصيل المركبة", "Model": "الطراز", "Plate": "لوحة التسجيل",
    "Mileage": "المسافة المقطوعة", "Edit vehicle": "تعديل المركبة", "Case timeline": "الجدول الزمني للحالة",
    "CASE DETAILS": "تفاصيل الحالة", "Vehicle & complaint": "المركبة والشكوى",
    "Close": "إغلاق", "Car model": "طراز السيارة", "Customer complaint, in their own words": "شكوى العميل بكلماته",
    "Cancel": "إلغاء", "Save details": "حفظ التفاصيل", "SUPABASE ACCOUNT": "حساب SUPABASE",
    "Sign in to Garage Workshop": "تسجيل الدخول إلى Garage Workshop",
    "Sign in with an authorized account to access shared records.": "سجل الدخول بحساب مصرح به للوصول إلى السجلات المشتركة.",
    "Email": "البريد الإلكتروني", "Password": "كلمة المرور", "Create account": "إنشاء حساب",
    "Sign in": "تسجيل الدخول", "VEHICLE": "المركبة", "New vehicle": "مركبة جديدة",
    "Soueast or Exeed model": "طراز Soueast أو Exeed", "Add vehicle": "إضافة المركبة",
    "New case": "حالة جديدة", "Mileage (optional)": "المسافة المقطوعة (اختياري)",
    "Describe the problem in the customer's words": "صف المشكلة بكلمات العميل",
    "Technical problem tag (optional)": "وسم المشكلة التقنية (اختياري)",
    "Problem description (optional)": "وصف المشكلة (اختياري)",
    "Choose or create a technical issue": "اختر مشكلة تقنية أو أنشئ واحدة",
    "Choose an existing issue from suggestions, or type a new name to create one.": "اختر مشكلة موجودة من الاقتراحات أو اكتب اسمًا جديدًا لإنشاء مشكلة.",
    "e.g. Bluetooth microphone": "مثال: ميكروفون Bluetooth", "Describe the technical issue": "صف المشكلة التقنية",
    "Open case": "فتح الحالة", "DIAGNOSIS": "التشخيص", "Add task": "إضافة مهمة",
    "Diagnosis result": "نتيجة التشخيص", "Record the findings or outcome for this task": "سجل النتائج أو مخرجات هذه المهمة",
    "Save task": "حفظ المهمة", "TECHNICAL ISSUE": "مشكلة تقنية", "Add problem": "إضافة مشكلة",
    "Edit problem": "تعديل المشكلة", "Tag name": "اسم الوسم", "Problem description": "وصف المشكلة",
    "Save problem": "حفظ المشكلة", "TECHNICAL ISSUE TASK": "مهمة المشكلة التقنية",
    "Edit technical issue task": "تعديل مهمة المشكلة التقنية", "Result / notes": "النتيجة / الملاحظات",
    "Record the result or findings": "سجل النتيجة أو النتائج", "FINAL STEP": "الخطوة الأخيرة",
    "Deliver vehicle": "تسليم المركبة", "Delivery date": "تاريخ التسليم",
    "Closing this case will add it to vehicle history and mark the repair order as delivered.": "سيؤدي إغلاق هذه الحالة إلى إضافتها إلى سجل المركبة وتحديد أمر الإصلاح كمكتمل التسليم.",
    "Confirm delivery": "تأكيد التسليم", "Unknown vehicle": "مركبة غير معروفة", "Not recorded": "غير مسجل",
    "Result:": "النتيجة:", "Pending": "قيد الانتظار", "Done": "مكتمل",
    "Mark incomplete": "تحديد كغير مكتمل", "Mark complete": "تحديد كمكتمل",
    "Edit task": "تعديل المهمة", "Remove fault code": "حذف رمز العطل",
    "Current stage": "المرحلة الحالية", "Case opened": "تم فتح الحالة", "Diagnosis started": "بدأ التشخيص",
    "Vehicle delivered": "تم تسليم المركبة", "Closed · Delivered": "مغلقة · تم التسليم",
    "Open": "مفتوحة", "Closed": "مغلقة", "Sync error": "خطأ في المزامنة",
    "Shared · synced": "مشترك · تمت المزامنة", "Connecting…": "جارٍ الاتصال…",
    "Syncing…": "جارٍ المزامنة…", "Connected": "متصل", "Disconnected": "غير متصل",
    "Update waiting": "تحديث قيد الانتظار", "Signed out": "تم تسجيل الخروج",
    "Sign in required": "يلزم تسجيل الدخول", "Access not authorized": "الوصول غير مصرح به",
    "Supabase sync error": "خطأ مزامنة Supabase", "Supabase not configured": "لم يتم إعداد Supabase",
    "Saved · Realtime reconnecting": "تم الحفظ · إعادة اتصال مباشر",
    "Shared records updated": "تم تحديث السجلات المشتركة", "Shared data updated": "تم تحديث البيانات المشتركة",
    "Loaded the latest shared data": "تم تحميل أحدث البيانات المشتركة",
    "Loaded the latest shared records": "تم تحميل أحدث السجلات المشتركة",
    "Previous local records were preserved in this browser.": "تم الاحتفاظ بالسجلات المحلية السابقة في هذا المتصفح.",
    "Fault code already added": "تمت إضافة رمز العطل مسبقًا",
    "Vehicle already exists; reusing it": "المركبة موجودة بالفعل وسيتم استخدامها",
    "Vehicle added": "تمت إضافة المركبة", "Case details saved": "تم حفظ تفاصيل الحالة",
    "Problem added": "تمت إضافة المشكلة", "Problem updated": "تم تحديث المشكلة",
    "Technical issue task added": "تمت إضافة مهمة المشكلة التقنية",
    "Technical issue task updated": "تم تحديث مهمة المشكلة التقنية",
    "Task no longer exists": "المهمة لم تعد موجودة", "Task updated": "تم تحديث المهمة",
    "Task added": "تمت إضافة المهمة", "Vehicle delivered and case closed": "تم تسليم المركبة وإغلاق الحالة",
    "Excel backup downloaded": "تم تنزيل نسخة Excel الاحتياطية",
    "Could not import Excel:": "تعذر استيراد Excel:", "Language": "اللغة",
    "Change language": "تغيير اللغة", "English": "الإنجليزية", "Français": "الفرنسية",
    "العربية": "العربية", "Search": "بحث", "case": "حالة", "cases": "حالات",
    "issue": "مشكلة", "issues": "مشكلات", "vehicle": "مركبة", "vehicles": "مركبات"
  }
};

const translatedTextNodes = new WeakMap();
const translatedAttributes = new WeakMap();
function translateText(value) {
  const source = value.trim();
  const dictionary = UI_TRANSLATIONS[currentLanguage];
  if (!dictionary) return value;
  let translated = dictionary[source];
  if (!translated) {
    const count = source.match(/^(\d+) (cases?|issues?|vehicles?)$/i);
    if (count) {
      const countKey = Number(count[1]) === 1 ? count[2].replace(/s$/, "") : count[2];
      translated = `${count[1]} ${dictionary[countKey] || count[2]}`;
    } else {
      const vehicleCases = source.match(/^Cases — (.+)$/);
      const openedDate = source.match(/^( · .* km · )Opened (.+)$/);
      const issueHeader = source.match(/^TECHNICAL ISSUE · (.+)$/);
      if (vehicleCases) translated = `${dictionary.Cases || "Cases"} — ${vehicleCases[1]}`;
      else if (openedDate) {
        const opened = currentLanguage === "fr" ? "Ouvert le" : "تاريخ الفتح";
        translated = `${openedDate[1]}${opened} ${openedDate[2]}`;
      }
      else if (issueHeader) translated = `${dictionary["TECHNICAL ISSUE"]}: ${issueHeader[1]}`;
    }
  }
  if (!translated) return value;
  return `${value.match(/^\s*/)[0]}${translated}${value.match(/\s*$/)[0]}`;
}

function translateSubtree(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || /^(SCRIPT|STYLE|TEXTAREA|INPUT|SELECT|OPTION)$/i.test(parent.tagName)) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  let node;
  while ((node = walker.nextNode())) {
    if (!translatedTextNodes.has(node)) translatedTextNodes.set(node, node.nodeValue);
    const source = translatedTextNodes.get(node);
    const result = currentLanguage === "en" ? source : translateText(source);
    if (node.nodeValue !== result) node.nodeValue = result;
  }
  const elements = root.nodeType === Node.ELEMENT_NODE ? [root, ...root.querySelectorAll("*")] : [];
  elements.forEach(element => {
    ["placeholder", "title", "aria-label"].forEach(attribute => {
      if (!element.hasAttribute(attribute)) return;
      let sources = translatedAttributes.get(element);
      if (!sources) {
        sources = {};
        translatedAttributes.set(element, sources);
      }
      if (!(attribute in sources)) sources[attribute] = element.getAttribute(attribute);
      const source = sources[attribute];
      const result = currentLanguage === "en" ? source : translateText(source);
      if (element.getAttribute(attribute) !== result) element.setAttribute(attribute, result);
    });
  });
}

function applyLanguage(language) {
  currentLanguage = ["en", "fr", "ar"].includes(language) ? language : "en";
  document.documentElement.lang = currentLanguage;
  document.documentElement.dir = currentLanguage === "ar" ? "rtl" : "ltr";
  document.getElementById("languageSelect").value = currentLanguage;
  localStorage.setItem("garage-language", currentLanguage);
  translateSubtree(document.body);
  renderCases();
  renderVehicles();
  renderTechnicalIssues();
  if (activeCaseId && getActiveCase()) {
    const conclusion = document.getElementById("diagnosticConclusion").value;
    renderDetail();
    document.getElementById("diagnosticConclusion").value = conclusion;
  }
  if (activeTechnicalIssueKey) renderIssueDetail();
}

document.getElementById("languageSelect").addEventListener("change", event => {
  applyLanguage(event.currentTarget.value);
});
applyLanguage(currentLanguage);
new MutationObserver(records => {
  records.forEach(record => {
    if (record.type === "childList") {
      record.addedNodes.forEach(node => {
        if (node.nodeType === Node.TEXT_NODE) {
          if (!translatedTextNodes.has(node)) translatedTextNodes.set(node, node.nodeValue);
          const source = translatedTextNodes.get(node);
          const result = currentLanguage === "en" ? source : translateText(source);
          if (node.nodeValue !== result) node.nodeValue = result;
        } else if (node.nodeType === Node.ELEMENT_NODE) {
          translateSubtree(node);
        }
      });
    } else if (record.type === "characterData") {
      const node = record.target;
      if (!translatedTextNodes.has(node)) translatedTextNodes.set(node, node.nodeValue);
      const source = translatedTextNodes.get(node);
      const result = currentLanguage === "en" ? source : translateText(source);
      if (node.nodeValue !== result) node.nodeValue = result;
    } else if (record.type === "attributes" && ["placeholder", "title", "aria-label"].includes(record.attributeName)) {
      translateSubtree(record.target);
    }
  });
}).observe(document.body, {
  subtree: true,
  childList: true,
  characterData: true,
  attributes: true,
  attributeFilter: ["placeholder", "title", "aria-label"]
});

document.addEventListener("keydown", event => {
  if (event.key !== "Enter" || event.defaultPrevented || event.isComposing || event.shiftKey) return;
  if (event.target.matches("textarea, [contenteditable='true']")) return;
  const dialog = event.target.closest("dialog[open]");
  const form = event.target.form || dialog?.querySelector("form");
  if (!dialog || !form) return;
  const submitter = form.querySelector("button.button.primary:not(:disabled), input[type='submit']:not(:disabled)");
  if (!submitter) return;
  event.preventDefault();
  form.requestSubmit(submitter);
});

renderCases();
renderVehicles();
renderTechnicalIssues();
initializeSynchronization();
