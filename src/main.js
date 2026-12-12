import { createClient } from "@supabase/supabase-js";
import QRCode from "qrcode";
import "./styles.css";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";
import { formatTicket } from "./lib/ticket.js";
import { encodeGuestPayload, parseGuestPayload } from "./lib/guest.js";
import { toPublicState } from "./lib/public-state.js";

const hasCloudConfig =
  SUPABASE_URL.startsWith("https://") &&
  !SUPABASE_URL.includes("YOUR_SUPABASE_URL") &&
  Boolean(SUPABASE_ANON_KEY) &&
  !SUPABASE_ANON_KEY.includes("YOUR_SUPABASE_ANON_KEY");

const sb = hasCloudConfig ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

const params = new URLSearchParams(window.location.search);
const initialLaneParam = (params.get("lane") || "").trim().toUpperCase();
const initialViewParam = (params.get("view") || "").trim().toLowerCase();

let mode = null;
let activeAdminTab = "waiting";
let soundEnabled = true;
let audioCtx = null;
let broadcastChannel = null;
let myTicket = null;
let myContactName = "";
let myContactPhone = "";
let myContactNote = "";
let hasSubmittedContact = false;
let leftTicketNumber = null;
let hasLeftQueue = false;
let clientId = null;
let lastAlertKey = "";
let syncTimer = null;
let realtimeChannel = null;
let isProcessingRequests = false;

let state = {
  laneId: "",
  name: "",
  hostPhone: "",
  prefix: "A",
  avgMins: 4,
  graceLimit: 10,
  status: "OPEN",
  nextNum: 1,
  nowServing: null,
  waiting: [],
  served: [],
  skipped: []
};

const el = (id) => document.getElementById(id);

function clampGraceLimit(val) {
  const num = parseInt(val, 10);
  if (Number.isNaN(num)) return 10;
  return Math.min(10, Math.max(1, num));
}

function parseTicketNumber(item) {
  if (item && typeof item.ticketNum === "number") return item.ticketNum;
  const str = String(item?.ticket || "");
  const match = str.match(/(\d+)$/);
  return match ? parseInt(match[1], 10) : 0;
}

function getLatestReferenceNumber() {
  const issuedMax = Math.max(0, (state.nextNum || 1) - 1);
  const servingNum = state.nowServing ? parseTicketNumber(state.nowServing) : 0;
  return Math.max(issuedMax, servingNum);
}

function getMissedDistance(entry) {
  const ticketNum = parseTicketNumber(entry);
  if (!ticketNum) return 0;
  const refNum = getLatestReferenceNumber();
  return Math.max(1, refNum - ticketNum);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTimeLabel(ts) {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch (_) {
    return "—";
  }
}

function showView(viewId) {
  ["viewRole", "viewAdmin", "viewCustomer", "viewKiosk"].forEach((id) => {
    const node = el(id);
    if (node) node.classList.toggle("hidden", id !== viewId);
  });
  const header = el("workspaceHeader");
  if (header) {
    header.classList.toggle("hidden", viewId === "viewCustomer");
  }
}

function getClientId(laneId, forceNew = false) {
  const key = "qf_client_" + laneId;
  try {
    let id = forceNew ? null : sessionStorage.getItem(key);
    if (!id) {
      id = "c_" + Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem(key, id);
    }
    return id;
  } catch (_) {
    return "c_" + Math.random().toString(36).slice(2, 10);
  }
}

function saveLocalSnapshot(laneState) {
  if (!laneState || !laneState.laneId) return;
  try {
    localStorage.setItem("qf_state_" + laneState.laneId, JSON.stringify(laneState));
  } catch (_) {}
}

function loadLocalSnapshot(laneId) {
  if (!laneId) return null;
  try {
    const raw = localStorage.getItem("qf_state_" + laneId);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function pushLocalQueueAction(laneId, action) {
  try {
    const key = "qf_actions_" + laneId;
    const existing = JSON.parse(localStorage.getItem(key) || "[]");
    existing.push(action);
    localStorage.setItem(key, JSON.stringify(existing.slice(-100)));
  } catch (_) {}
}

function setStatus(text, tone = "amber") {
  const badge = el("statusBadge");
  const label = el("statusText");
  if (!badge || !label) return;
  const map = {
    amber: "bg-[var(--color-warn-bg)] text-[var(--color-warn-text)]",
    emerald: "bg-[var(--color-accent-bg)] text-[var(--color-accent)]",
    rose: "bg-[var(--color-danger-bg)] text-[var(--color-danger-text)]"
  };
  badge.className = "inline-flex items-center gap-1.5 text-[12px] font-medium leading-[1.35] px-2.5 py-1 rounded-full " + (map[tone] || map.amber);
  label.textContent = text;
}

function playChime() {
  if (!soundEnabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    audioCtx = audioCtx || new AudioCtx();
    const ctx = audioCtx;
    if (ctx.state === "suspended") ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.18);
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.45);
  } catch (_) {}
  if (navigator.vibrate) {
    try { navigator.vibrate([160, 80, 160]); } catch (_) {}
  }
}

function setupBroadcast(laneId, onMsg) {
  if (broadcastChannel) {
    try { broadcastChannel.close(); } catch (_) {}
  }
  if ("BroadcastChannel" in window) {
    broadcastChannel = new BroadcastChannel("queueflow-" + laneId);
    broadcastChannel.onmessage = (ev) => onMsg(ev.data);
  }
}

async function writeCloudLaneState(laneState) {
  if (!sb || !laneState || !laneState.laneId || !laneState.adminToken) return;
  try {
    const { error } = await sb.rpc("qf_publish_state", {
      p_lane_id: laneState.laneId,
      p_token: laneState.adminToken,
      p_state: { ...toPublicState(laneState), graceLimit: clampGraceLimit(laneState.graceLimit) }
    });
    if (error) console.warn("Cloud lane write failed:", error.message);
  } catch (err) {
    console.warn("Cloud lane write failed:", err);
  }
}

async function readCloudLaneState(laneId) {
  if (!sb || !laneId) return null;
  try {
    const { data, error } = await sb
      .from("qf_lanes")
      .select("state")
      .eq("lane_id", laneId)
      .maybeSingle();
    if (error) return null;
    return data && data.state ? data.state : null;
  } catch (_) {
    return null;
  }
}

function publishState() {
  state.graceLimit = clampGraceLimit(state.graceLimit);
  saveLocalSnapshot(state);
  try {
    localStorage.setItem("qf_admin_" + state.laneId, JSON.stringify(state));
    localStorage.setItem("qf_last_admin_lane", state.laneId);
  } catch (_) {}
  writeCloudLaneState(state);
  const payload = { type: "STATE_UPDATE", state };
  if (broadcastChannel) {
    try { broadcastChannel.postMessage(payload); } catch (_) {}
  }
  renderAdmin();
  renderKiosk();
}

function getBaseUrl() {
  const customBase = el("baseUrlInput")?.value?.trim();
  let base = customBase || (window.location.origin + window.location.pathname);
  if (base.startsWith("file://")) base = window.location.href.split("?")[0];
  return base;
}

function getJoinUrl(laneId) {
  const url = new URL(getBaseUrl());
  url.searchParams.set("lane", laneId);
  url.searchParams.delete("view");
  return url.toString();
}

function getKioskUrl(laneId) {
  const url = new URL(window.location.origin + window.location.pathname);
  if (window.location.href.startsWith("file://")) {
    const fileUrl = new URL(window.location.href.split("?")[0]);
    fileUrl.searchParams.set("lane", laneId);
    fileUrl.searchParams.set("view", "kiosk");
    return fileUrl.toString();
  }
  url.searchParams.set("lane", laneId);
  url.searchParams.set("view", "kiosk");
  return url.toString();
}

function renderQr(containerId, text, size = 164) {
  const box = el(containerId);
  if (!box || box.dataset.qr === text) return;
  box.dataset.qr = text;
  box.innerHTML = "";
  const canvas = document.createElement("canvas");
  box.appendChild(canvas);
  QRCode.toCanvas(canvas, text, { width: size, margin: 1 }).catch(() => { box.textContent = text; });
}

function handleAssignTicket(name = "", phone = "", note = "", reqClientId = "") {
  if (state.status === "PAUSED") return null;
  if (reqClientId) {
    const existingWait = state.waiting.find((w) => w.clientId === reqClientId);
    if (existingWait) return existingWait.ticket;
    if (state.nowServing && state.nowServing.clientId === reqClientId) {
      return state.nowServing.ticket;
    }
  }
  const ticketNum = state.nextNum;
  const ticket = formatTicket(state.prefix, ticketNum);
  state.nextNum += 1;
  state.waiting.push({
    ticket,
    ticketNum,
    name: name.trim(),
    phone: phone.trim(),
    note: note.trim(),
    joinedAt: Date.now(),
    clientId: reqClientId || ""
  });
  return ticket;
}

function requeueMissedTicket(ticketCode) {
  const graceLimit = clampGraceLimit(state.graceLimit);
  const idx = (state.skipped || []).findIndex((s) => s.ticket === ticketCode);
  if (idx === -1) return;

  const entry = state.skipped[idx];
  const missedBy = getMissedDistance(entry);

  // Rule: Late by more than graceLimit (max 10) -> canceled, no requeue
  if (missedBy > graceLimit || missedBy > 10) return;

  state.skipped.splice(idx, 1);

  const insertIndex = Math.min(2, state.waiting.length);
  const requeuedItem = {
    ticket: entry.ticket,
    ticketNum: parseTicketNumber(entry),
    name: entry.name || "",
    phone: entry.phone || "",
    note: entry.note || "",
    joinedAt: entry.joinedAt || Date.now(),
    clientId: entry.clientId || "",
    requeuedAfter: 2,
    missedBy
  };

  state.waiting.splice(insertIndex, 0, requeuedItem);
  publishState();
}

async function processPendingRequests(laneId) {
  if (mode !== "admin" || isProcessingRequests) return;
  isProcessingRequests = true;
  try {
    let changed = false;

    try {
      const reqKey = "qf_actions_" + laneId;
      const actions = JSON.parse(localStorage.getItem(reqKey) || "[]");
      const remaining = [];
      for (const act of actions) {
        if (!act || act.laneId !== laneId) {
          remaining.push(act);
          continue;
        }
        if (act.reqType === "REQUEST_TICKET") {
          const ticket = handleAssignTicket(
            act.guestName || "",
            act.guestPhone || "",
            act.guestNote || "",
            act.clientId || ""
          );
          if (ticket) {
            changed = true;
            if (broadcastChannel) {
              try {
                broadcastChannel.postMessage({
                  type: "TICKET_ASSIGNED",
                  clientId: act.clientId,
                  ticket
                });
              } catch (_) {}
            }
          }
        } else if (act.reqType === "LEAVE_QUEUE" && act.ticket) {
          const beforeLen = state.waiting.length;
          state.waiting = state.waiting.filter((w) => w.ticket !== act.ticket);
          if (state.waiting.length !== beforeLen) changed = true;
        }
      }
      localStorage.setItem(reqKey, JSON.stringify(remaining));
    } catch (_) {}

    if (sb && state.adminToken) {
      const { data: rows, error } = await sb.rpc("qf_fetch_requests", { p_lane_id: laneId, p_token: state.adminToken });
      if (!error && Array.isArray(rows)) {
        for (const row of rows) {
          let ticket = "";
          if (row.req_type === "REQUEST_TICKET") {
            const parsed = parseGuestPayload(row.guest_name || "");
            ticket = handleAssignTicket(parsed.name, parsed.phone, parsed.note, row.client_id || "") || "";
            if (ticket) changed = true;
          } else if (row.req_type === "LEAVE_QUEUE" && row.client_id) {
            const before = state.waiting.length;
            state.waiting = state.waiting.filter((w) => w.clientId !== row.client_id);
            if (state.waiting.length !== before) changed = true;
          }
          await sb.rpc("qf_mark_request", { p_lane_id: laneId, p_token: state.adminToken, p_req_id: row.req_id, p_ticket: ticket });
        }
      }
    }

    if (changed) {
      publishState();
    }
  } finally {
    isProcessingRequests = false;
  }
}

function cleanupSyncListeners() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
  if (realtimeChannel && sb) {
    try { sb.removeChannel(realtimeChannel); } catch (_) {}
    realtimeChannel = null;
  }
}

async function startHost(laneId) {
  cleanupSyncListeners();
  saveLocalSnapshot(state);
  await writeCloudLaneState(state);

  setupBroadcast(laneId, (msg) => {
    if (!msg || mode !== "admin") return;
    if (msg.type === "REQUEST_TICKET") {
      pushLocalQueueAction(laneId, {
        reqType: "REQUEST_TICKET",
        clientId: msg.clientId,
        guestName: msg.name || "",
        guestPhone: msg.phone || "",
        guestNote: msg.note || "",
        laneId
      });
      processPendingRequests(laneId);
    } else if (msg.type === "LEAVE_QUEUE" && msg.ticket) {
      pushLocalQueueAction(laneId, {
        reqType: "LEAVE_QUEUE",
        ticket: msg.ticket,
        laneId
      });
      processPendingRequests(laneId);
    }
  });

  if (sb) {
    setStatus("Cloud Live • Ready for Scans", "emerald");
    realtimeChannel = sb
      .channel("host-" + laneId)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "qf_requests", filter: "lane_id=eq." + laneId },
        () => processPendingRequests(laneId)
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          setStatus("Cloud Live • Ready for Scans", "emerald");
        }
      });
  } else {
    setStatus("Local / Tab Sync Active", "amber");
  }

  processPendingRequests(laneId);
  syncTimer = setInterval(() => {
    if (mode === "admin") processPendingRequests(laneId);
  }, 2500);
}

async function startKiosk(laneId) {
  cleanupSyncListeners();
  mode = "kiosk";
  state.laneId = laneId;
  showView("viewKiosk");

  const applyKioskState = (nextState) => {
    if (!nextState) return;
    state = { ...state, ...nextState };
    saveLocalSnapshot(state);
    renderKiosk();
  };

  const localSnap = loadLocalSnapshot(laneId);
  if (localSnap && localSnap.laneId === laneId) {
    applyKioskState(localSnap);
  }

  setupBroadcast(laneId, (msg) => {
    if (msg && msg.type === "STATE_UPDATE" && msg.state) {
      applyKioskState(msg.state);
    }
  });

  if (sb) {
    const cloudSnap = await readCloudLaneState(laneId);
    if (cloudSnap) applyKioskState(cloudSnap);

    realtimeChannel = sb
      .channel("kiosk-" + laneId)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "qf_lanes", filter: "lane_id=eq." + laneId },
        (payload) => {
          if (payload.new && payload.new.state) {
            applyKioskState(payload.new.state);
          }
        }
      )
      .subscribe();
  }

  syncTimer = setInterval(async () => {
    if (mode !== "kiosk") return;
    const snapLocal = loadLocalSnapshot(laneId);
    if (snapLocal && snapLocal.laneId === laneId) applyKioskState(snapLocal);
    if (sb) {
      const snapCloud = await readCloudLaneState(laneId);
      if (snapCloud && snapCloud.laneId === laneId) applyKioskState(snapCloud);
    }
  }, 5000);

  renderKiosk();
}

async function submitContactAndJoin(name, phone, note) {
  const laneId = state.laneId;
  if (!laneId) return;

  myContactName = name.trim();
  myContactPhone = phone.trim();
  myContactNote = (note || "").trim();
  hasSubmittedContact = true;
  hasLeftQueue = false;
  leftTicketNumber = null;

  try {
    sessionStorage.setItem("qf_contact_done_" + laneId, "1");
    sessionStorage.setItem("qf_contact_name_" + laneId, myContactName);
    sessionStorage.setItem("qf_contact_phone_" + laneId, myContactPhone);
    sessionStorage.setItem("qf_contact_note_" + laneId, myContactNote);
  } catch (_) {}

  renderCustomer();

  const reqId = "req_" + laneId + "_" + clientId;
  const encodedGuest = encodeGuestPayload(myContactName, myContactPhone, myContactNote);

  pushLocalQueueAction(laneId, {
    reqId,
    reqType: "REQUEST_TICKET",
    clientId,
    guestName: myContactName,
    guestPhone: myContactPhone,
    guestNote: myContactNote,
    laneId
  });

  if (broadcastChannel) {
    try {
      broadcastChannel.postMessage({
        type: "REQUEST_TICKET",
        clientId,
        name: myContactName,
        phone: myContactPhone,
        note: myContactNote
      });
    } catch (_) {}
  }

  if (sb) {
    try {
      await sb.rpc("qf_request_ticket", { p_req_id: reqId, p_lane_id: laneId, p_client_id: clientId, p_guest: encodedGuest });
    } catch (err) {
      console.warn("Ticket request write failed:", err);
    }
  }
}

async function startCustomer(laneId, forceFreshClient = false) {
  cleanupSyncListeners();
  mode = "customer";
  hasLeftQueue = false;
  leftTicketNumber = null;
  myTicket = null;
  state.laneId = laneId;
  clientId = getClientId(laneId, forceFreshClient);
  showView("viewCustomer");

  const savedTicketKey = "qf_ticket_" + laneId;
  if (forceFreshClient) {
    hasSubmittedContact = false;
    myContactName = "";
    myContactPhone = "";
    myContactNote = "";
    try {
      sessionStorage.removeItem("qf_contact_done_" + laneId);
      sessionStorage.removeItem("qf_contact_name_" + laneId);
      sessionStorage.removeItem("qf_contact_phone_" + laneId);
      sessionStorage.removeItem("qf_contact_note_" + laneId);
      sessionStorage.removeItem(savedTicketKey);
      if (clientId) localStorage.removeItem(savedTicketKey + "_" + clientId);
    } catch (_) {}
  } else {
    try {
      myContactName = sessionStorage.getItem("qf_contact_name_" + laneId) || "";
      myContactPhone = sessionStorage.getItem("qf_contact_phone_" + laneId) || "";
      myContactNote = sessionStorage.getItem("qf_contact_note_" + laneId) || "";
      myTicket =
        sessionStorage.getItem(savedTicketKey) ||
        localStorage.getItem(savedTicketKey + "_" + clientId);
      hasSubmittedContact = Boolean(myTicket) || sessionStorage.getItem("qf_contact_done_" + laneId) === "1";
    } catch (_) {
      hasSubmittedContact = false;
    }
  }

  const syncTicketFromState = (nextState) => {
    if (!nextState) return;
    state = { ...state, ...nextState };
    saveLocalSnapshot(state);
    if (!hasLeftQueue && !myTicket && clientId && Array.isArray(state.waiting)) {
      const foundWait = state.waiting.find((w) => w.clientId === clientId);
      if (foundWait) {
        myTicket = foundWait.ticket;
        hasSubmittedContact = true;
      }
    }
    if (!hasLeftQueue && !myTicket && clientId && state.nowServing && state.nowServing.clientId === clientId) {
      myTicket = state.nowServing.ticket;
      hasSubmittedContact = true;
    }
    if (!hasLeftQueue && myTicket) {
      try {
        sessionStorage.setItem(savedTicketKey, myTicket);
        localStorage.setItem(savedTicketKey + "_" + clientId, myTicket);
      } catch (_) {}
    }
    renderCustomer();
  };

  const localSnap = loadLocalSnapshot(laneId);
  if (localSnap && localSnap.laneId === laneId) {
    syncTicketFromState(localSnap);
  }

  setupBroadcast(laneId, (msg) => {
    if (!msg || hasLeftQueue) return;
    if (msg.type === "STATE_UPDATE" && msg.state) {
      syncTicketFromState(msg.state);
    } else if (msg.type === "TICKET_ASSIGNED" && msg.ticket) {
      if (!msg.clientId || msg.clientId === clientId) {
        myTicket = msg.ticket;
        hasSubmittedContact = true;
        try {
          sessionStorage.setItem(savedTicketKey, myTicket);
          localStorage.setItem(savedTicketKey + "_" + clientId, myTicket);
        } catch (_) {}
        renderCustomer();
      }
    }
  });

  const reqId = "req_" + laneId + "_" + clientId;

  if (sb) {
    const cloudSnap = await readCloudLaneState(laneId);
    if (cloudSnap) {
      syncTicketFromState(cloudSnap);
    }

    if (!myTicket && hasSubmittedContact) {
      try {
        const { data: tv0 } = await sb.rpc("qf_get_ticket", { p_req_id: reqId });
        const existingReq = tv0 ? { ticket: tv0 } : null;

        if (existingReq && existingReq.ticket) {
          myTicket = existingReq.ticket;
          try {
            sessionStorage.setItem(savedTicketKey, myTicket);
            localStorage.setItem(savedTicketKey + "_" + clientId, myTicket);
          } catch (_) {}
          renderCustomer();
        }
      } catch (err) {
        console.warn("Ticket request check failed:", err);
      }
    }

    realtimeChannel = sb
      .channel("cust-" + laneId + "-" + clientId)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "qf_lanes", filter: "lane_id=eq." + laneId },
        (payload) => {
          if (!hasLeftQueue && payload.new && payload.new.state) {
            syncTicketFromState(payload.new.state);
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "qf_requests", filter: "req_id=eq." + reqId },
        (payload) => {
          if (!hasLeftQueue && payload.new && payload.new.ticket) {
            myTicket = payload.new.ticket;
            hasSubmittedContact = true;
            try {
              sessionStorage.setItem(savedTicketKey, myTicket);
              localStorage.setItem(savedTicketKey + "_" + clientId, myTicket);
            } catch (_) {}
            renderCustomer();
          }
        }
      )
      .subscribe();
  }

  syncTimer = setInterval(async () => {
    if (mode !== "customer" || hasLeftQueue) return;
    const snapLocal = loadLocalSnapshot(laneId);
    if (snapLocal && snapLocal.laneId === laneId) {
      syncTicketFromState(snapLocal);
    }
    if (sb) {
      const snapCloud = await readCloudLaneState(laneId);
      if (snapCloud && snapCloud.laneId === laneId) {
        syncTicketFromState(snapCloud);
      }
      if (hasSubmittedContact && !myTicket) {
        try {
          const { data: tv1 } = await sb.rpc("qf_get_ticket", { p_req_id: reqId });
          const reqRow = tv1 === null || tv1 === undefined ? null : { ticket: tv1 };
          if (reqRow && reqRow.ticket) {
            myTicket = reqRow.ticket;
            try {
              sessionStorage.setItem(savedTicketKey, myTicket);
              localStorage.setItem(savedTicketKey + "_" + clientId, myTicket);
            } catch (_) {}
            renderCustomer();
          } else if (!reqRow) {
            const encodedGuest = encodeGuestPayload(myContactName, myContactPhone, myContactNote);
            await sb.rpc("qf_request_ticket", { p_req_id: reqId, p_lane_id: laneId, p_client_id: clientId, p_guest: encodedGuest });
          }
        } catch (_) {}
      }
    }
  }, 5000);

  renderCustomer();
}

function historyCountLabel() {
  const noShows = (state.skipped || []).length;
  return state.served.length + " served" + (noShows ? " · " + noShows + " no-show" : "");
}

function setAdminTab(tabName) {
  activeAdminTab = tabName === "history" ? "history" : "waiting";
  const isHistory = activeAdminTab === "history";

  el("tabWaiting").setAttribute("aria-selected", String(!isHistory));
  el("tabHistory").setAttribute("aria-selected", String(isHistory));

  el("tabWaiting").className = !isHistory
    ? "px-3.5 py-1.5 text-[13px] font-medium rounded-md bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm"
    : "px-3.5 py-1.5 text-[13px] font-medium rounded-md text-[var(--text-secondary)] hover:text-[var(--text-primary)]";

  el("tabHistory").className = isHistory
    ? "px-3.5 py-1.5 text-[13px] font-medium rounded-md bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm"
    : "px-3.5 py-1.5 text-[13px] font-medium rounded-md text-[var(--text-secondary)] hover:text-[var(--text-primary)]";

  el("panelWaiting").classList.toggle("hidden", isHistory);
  el("panelHistory").classList.toggle("hidden", !isHistory);
  el("tabCountLabel").textContent = isHistory
    ? historyCountLabel()
    : state.waiting.length + " waiting";
}

function renderAdmin() {
  const graceLimit = clampGraceLimit(state.graceLimit);
  state.graceLimit = graceLimit;

  el("adminLaneTitle").textContent = state.name || "Queue Lane";
  el("adminLaneId").textContent = state.laneId;
  el("adminHostPhone").textContent = state.hostPhone || "—";
  el("kpiServing").textContent = state.nowServing ? state.nowServing.ticket : "—";
  el("kpiWaiting").textContent = String(state.waiting.length);
  el("kpiEstWait").textContent = (state.waiting.length * (state.avgMins || 4)) + "m";
  el("kpiServed").textContent = String(state.served.length);
  el("pauseBtnLabel").textContent = state.status === "PAUSED" ? "Resume Lane" : "Pause Lane";
  el("graceRuleDisplay").textContent = String(graceLimit);
  el("graceRuleOverDisplay").textContent = String(graceLimit);
  if (document.activeElement !== el("adminGraceLimitInput")) {
    el("adminGraceLimitInput").value = String(graceLimit);
  }
  el("tabCountLabel").textContent = activeAdminTab === "history"
    ? historyCountLabel()
    : state.waiting.length + " waiting";

  const joinUrl = getJoinUrl(state.laneId);
  el("joinUrlDisplay").value = joinUrl;
  renderQr("qrContainer", joinUrl, 156);

  const list = el("panelWaiting");
  if (!state.waiting.length) {
    list.innerHTML = '<p class="py-4 text-[var(--text-muted)] text-[12px]">No customers waiting right now.</p>';
  } else {
    list.innerHTML = state.waiting.map((item, idx) => {
      const contactMeta = [item.name, item.phone].filter(Boolean).join(" • ") || ("Position #" + (idx + 1));
      const requeueBadge = item.requeuedAfter
        ? `<span class="ml-2 inline-flex px-2 py-0.5 text-[11px] font-medium rounded-full bg-[var(--color-warn-bg)] text-[var(--color-warn-text)]">Requeued (late by ${item.missedBy})</span>`
        : "";
      const noteHtml = item.note
        ? `<div class="text-[12px] text-[var(--text-secondary)] mt-0.5">${escapeHtml(item.note)}</div>`
        : "";
      return `
        <div class="py-3 flex items-center justify-between gap-4">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center">
              <span class="font-mono font-semibold text-[var(--text-primary)] tabular-nums">${escapeHtml(item.ticket)}</span>
              <span class="text-[12px] text-[var(--text-muted)] ml-2">${escapeHtml(contactMeta)}</span>
              ${requeueBadge}
            </div>
            ${noteHtml}
          </div>
          <button data-serve-ticket="${escapeHtml(item.ticket)}" type="button" class="serve-now-btn shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]">
            <svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 12h14M13 6l6 6-6 6" />
            </svg>
            <span>Serve Now</span>
          </button>
        </div>
      `;
    }).join("");

    list.querySelectorAll(".serve-now-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.getAttribute("data-serve-ticket");
        const idx = state.waiting.findIndex((w) => w.ticket === target);
        if (idx !== -1) {
          if (state.nowServing) {
            state.served.unshift({ ...state.nowServing, servedAt: Date.now() });
          }
          const [picked] = state.waiting.splice(idx, 1);
          state.nowServing = { ...picked, calledAt: Date.now(), recallCount: 0 };
          publishState();
        }
      });
    });
  }

  const historyBody = el("historyTableBody");
  const history = [
    ...state.served.map((e) => ({ ...e, outcome: "served", at: e.servedAt || e.calledAt })),
    ...(state.skipped || []).map((e) => ({ ...e, outcome: "noshow", at: e.skippedAt || e.calledAt }))
  ].sort((a, b) => (b.at || 0) - (a.at || 0));

  if (!history.length) {
    historyBody.innerHTML = '<tr><td colspan="6" class="py-4 text-[12px] text-[var(--text-muted)]">No history recorded yet.</td></tr>';
  } else {
    historyBody.innerHTML = history.map((entry) => {
      const missed = entry.outcome === "noshow";
      const missedBy = missed ? getMissedDistance(entry) : 0;
      const canRequeue = missed && missedBy >= 1 && missedBy <= graceLimit && missedBy <= 10;

      const rowClass = missed ? "bg-[var(--color-danger-bg)] text-[var(--color-danger-text)]" : "";
      const cell = missed ? "text-[var(--color-danger-text)]" : "text-[var(--text-secondary)]";
      const nameCell = missed ? "text-[var(--color-danger-text)] font-medium" : "text-[var(--text-primary)]";

      const badge = missed
        ? `<span class="inline-flex px-2 py-0.5 text-[12px] font-medium rounded-full border border-red-300 bg-[var(--bg-surface)] text-[var(--color-danger-text)]">No-show (late ${missedBy})</span>`
        : '<span class="inline-flex px-2 py-0.5 text-[12px] font-medium rounded-full bg-[var(--color-accent-bg)] text-[var(--color-accent)]">Served</span>';

      let actionHtml = '<span class="text-[12px] text-[var(--text-muted)]">—</span>';
      if (missed) {
        if (canRequeue) {
          actionHtml = `
            <button data-requeue-ticket="${escapeHtml(entry.ticket)}" type="button"
              class="requeue-noshow-btn inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-medium rounded-lg border border-amber-300 bg-[var(--color-warn-bg)] text-[var(--color-warn-text)] hover:opacity-90">
              <span>Serve After 2</span>
            </button>`;
        } else {
          actionHtml = `
            <span class="inline-flex px-2 py-0.5 text-[11px] font-semibold rounded-md border border-red-300 bg-[var(--bg-surface)] text-[var(--color-danger-text)]">
              Canceled (&gt;${graceLimit}) • New Ticket
            </span>`;
        }
      }

      return `
      <tr class="${rowClass}">
        <td class="py-2.5 pr-3 pl-2 font-mono font-semibold tabular-nums">${escapeHtml(entry.ticket)}</td>
        <td class="py-2.5 px-3 tabular-nums ${cell}">${escapeHtml(formatTimeLabel(entry.at))}</td>
        <td class="py-2.5 px-3 ${nameCell}">${escapeHtml(entry.name || "—")}</td>
        <td class="py-2.5 px-3 tabular-nums ${cell}">${escapeHtml(entry.phone || "—")}</td>
        <td class="py-2.5 px-3">${badge}</td>
        <td class="py-2.5 pl-3 pr-2 text-right">${actionHtml}</td>
      </tr>`;
    }).join("");

    historyBody.querySelectorAll(".requeue-noshow-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ticketCode = btn.getAttribute("data-requeue-ticket");
        if (ticketCode) requeueMissedTicket(ticketCode);
      });
    });
  }
}

function updateCustomerHostPhoneUI() {
  const hostPhone = (state.hostPhone || "").trim();
  const telHref = hostPhone ? "tel:" + hostPhone.replace(/[^+\d]/g, "") : "#";

  const contactBadge = el("contactHostPhoneBadge");
  const contactText = el("contactHostPhoneText");
  if (contactBadge && contactText) {
    if (hostPhone) {
      contactText.textContent = hostPhone;
      contactBadge.href = telHref;
      contactBadge.classList.remove("hidden");
    } else {
      contactBadge.classList.add("hidden");
    }
  }

  const activeLink = el("activeHostPhoneLink");
  const activeText = el("activeHostPhoneText");
  if (activeLink && activeText) {
    if (hostPhone) {
      activeText.textContent = "Desk: " + hostPhone;
      activeLink.href = telHref;
      activeLink.classList.remove("hidden");
    } else {
      activeLink.classList.add("hidden");
    }
  }

  const leftPhoneLine = el("leftHostPhoneLine");
  if (leftPhoneLine) {
    if (hostPhone) {
      leftPhoneLine.textContent = "Desk phone: " + hostPhone;
      leftPhoneLine.classList.remove("hidden");
    } else {
      leftPhoneLine.classList.add("hidden");
    }
  }
}

function renderCustomer() {
  const card = el("customerCard");
  const contactBox = el("customerContactFormState");
  const activeBox = el("customerActiveState");
  const leftBox = el("customerLeftState");
  const graceLimit = clampGraceLimit(state.graceLimit);

  if (el("custGraceMax")) el("custGraceMax").textContent = String(graceLimit);
  if (el("custGraceOver")) el("custGraceOver").textContent = String(graceLimit);

  card.className = "w-full max-w-md bg-[var(--bg-surface)] border border-[var(--border-hairline)] rounded-2xl p-6 sm:p-8 shadow-sm";
  updateCustomerHostPhoneUI();

  if (hasLeftQueue) {
    contactBox.classList.add("hidden");
    activeBox.classList.add("hidden");
    leftBox.classList.remove("hidden");
    el("leftLaneName").textContent = state.name || state.laneId;
    el("leftTicketSummary").textContent = leftTicketNumber
      ? "Ticket " + leftTicketNumber + " has been removed from the queue."
      : "Your spot in line has been released.";
    return;
  }

  if (!hasSubmittedContact && !myTicket) {
    contactBox.classList.remove("hidden");
    activeBox.classList.add("hidden");
    leftBox.classList.add("hidden");
    el("contactLaneLabel").textContent = state.name || state.laneId;
    return;
  }

  contactBox.classList.add("hidden");
  activeBox.classList.remove("hidden");
  leftBox.classList.add("hidden");

  el("customerLaneLabel").textContent = state.name || state.laneId;
  el("customerTicketNum").textContent = myTicket || "—";
  const servingTicket = state.nowServing ? state.nowServing.ticket : null;
  el("custNowServing").textContent = servingTicket || "—";

  const pill = el("customerStatusPill");

  if (!myTicket) {
    el("custAhead").textContent = "—";
    pill.className = "inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-medium rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] shrink-0";
    pill.textContent = state.status === "PAUSED" ? "Lane Paused" : "Issuing Ticket...";
    el("custEstWaitText").textContent = state.status === "PAUSED"
      ? "New tickets are temporarily paused."
      : "Assigning your spot in line...";
    return;
  }

  if (servingTicket === myTicket) {
    el("custAhead").textContent = "0";
    pill.className = "inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-semibold rounded-full bg-[var(--color-accent-bg)] text-[var(--color-accent)] shrink-0";
    pill.textContent = "It's Your Turn!";
    card.className = "w-full max-w-md bg-[var(--color-accent-bg)] border-2 border-[var(--color-accent)] rounded-2xl p-6 sm:p-8 shadow-sm";
    el("custEstWaitText").textContent = "Please proceed to the counter now.";
    const alertKey = myTicket + "-" + (state.nowServing?.recallCount || 0);
    if (lastAlertKey !== alertKey) {
      lastAlertKey = alertKey;
      playChime();
    }
  } else {
    const idx = state.waiting.findIndex((w) => w.ticket === myTicket);
    if (idx === -1) {
      const skippedEntry = (state.skipped || []).find((s) => s.ticket === myTicket);
      el("custAhead").textContent = "—";
      if (skippedEntry) {
        const missedBy = getMissedDistance(skippedEntry);
        if (missedBy <= graceLimit && missedBy <= 10) {
          pill.className = "inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-medium rounded-full bg-[var(--color-warn-bg)] text-[var(--color-warn-text)] shrink-0";
          pill.textContent = "Missed Turn (Late by " + missedBy + ")";
          el("custEstWaitText").textContent = "Show your ticket to staff upon arrival to be served after 2 numbers.";
        } else {
          pill.className = "inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-medium rounded-full bg-[var(--color-danger-bg)] text-[var(--color-danger-text)] shrink-0";
          pill.textContent = "Queue Canceled";
          el("custEstWaitText").textContent = "Late by more than " + graceLimit + " numbers. Please get a new ticket.";
        }
      } else {
        pill.className = "inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-medium rounded-full bg-[var(--bg-subtle)] text-[var(--text-muted)] shrink-0";
        pill.textContent = "Session Ended";
        el("custEstWaitText").textContent = "Your ticket is no longer in the waiting line.";
      }
    } else {
      el("custAhead").textContent = String(idx);
      pill.className = idx === 0
        ? "inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-medium rounded-full bg-[var(--color-warn-bg)] text-[var(--color-warn-text)] shrink-0"
        : "inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-medium rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)] shrink-0";
      pill.textContent = idx === 0 ? "Up Next" : "In Queue";
      el("custEstWaitText").textContent = idx === 0
        ? "Get ready — you're next in line."
        : "Estimated wait: ~" + (idx * (state.avgMins || 4)) + " mins";
    }
  }
}

function renderKiosk() {
  el("kioskLaneName").textContent = state.name || "Queue Display";
  el("kioskServing").textContent = state.nowServing ? state.nowServing.ticket : "—";
  el("kioskNextUp").textContent = state.waiting[0] ? state.waiting[0].ticket : "None";
  el("kioskLaneCode").textContent = "Lane Code: " + state.laneId;
  renderQr("kioskQrContainer", getJoinUrl(state.laneId), 152);
}

el("createLaneForm")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const hostPhoneVal = el("laneHostPhoneInput").value.trim();
  if (!hostPhoneVal) return;

  const laneId = "LANE-" + Math.random().toString(36).substring(2, 6).toUpperCase();
  state = {
    laneId,
    name: el("laneNameInput").value.trim() || "Service Lane",
    hostPhone: hostPhoneVal,
    adminToken: crypto.randomUUID(),
    prefix: (el("lanePrefixInput").value.trim() || "A").toUpperCase(),
    avgMins: Math.max(1, parseInt(el("laneAvgMinsInput").value, 10) || 4),
    graceLimit: clampGraceLimit(el("laneGraceLimitInput").value),
    status: "OPEN",
    nextNum: 1,
    nowServing: null,
    waiting: [],
    served: [],
    skipped: []
  };
  mode = "admin";
  activeAdminTab = "waiting";
  showView("viewAdmin");
  setAdminTab("waiting");
  el("btnKiosk").classList.remove("hidden");
  el("btnExport").classList.remove("hidden");
  renderAdmin();
  startHost(laneId);
});

el("adminGraceLimitInput")?.addEventListener("change", (e) => {
  const clamped = clampGraceLimit(e.target.value);
  e.target.value = String(clamped);
  state.graceLimit = clamped;
  publishState();
});

el("btnJoinManual")?.addEventListener("click", () => {
  const code = el("joinLaneCodeInput").value.trim().toUpperCase();
  if (!code) return;
  startCustomer(code);
});

el("customerDetailsForm")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const nameVal = el("custNameInput").value.trim();
  const phoneVal = el("custPhoneInput").value.trim();
  const noteVal = el("custNoteInput").value.trim();
  if (!nameVal || !phoneVal) return;
  submitContactAndJoin(nameVal, phoneVal, noteVal);
});

el("tabWaiting")?.addEventListener("click", () => setAdminTab("waiting"));
el("tabHistory")?.addEventListener("click", () => setAdminTab("history"));

el("btnCallNext")?.addEventListener("click", () => {
  if (state.nowServing) state.served.unshift({ ...state.nowServing, servedAt: Date.now() });
  const next = state.waiting.shift() || null;
  state.nowServing = next ? { ...next, calledAt: Date.now(), recallCount: 0 } : null;
  publishState();
});

el("btnRecall")?.addEventListener("click", () => {
  if (!state.nowServing) return;
  state.nowServing.recallCount = (state.nowServing.recallCount || 0) + 1;
  publishState();
});

el("btnSkip")?.addEventListener("click", () => {
  if (!state.nowServing) return;
  state.skipped.unshift({
    ...state.nowServing,
    ticketNum: parseTicketNumber(state.nowServing),
    skippedAt: Date.now()
  });
  const next = state.waiting.shift() || null;
  state.nowServing = next ? { ...next, calledAt: Date.now(), recallCount: 0 } : null;
  publishState();
});

el("btnTogglePause")?.addEventListener("click", () => {
  state.status = state.status === "PAUSED" ? "OPEN" : "PAUSED";
  publishState();
});

el("btnResetLane")?.addEventListener("click", () => {
  if (!confirm("Reset this lane? All waiting, served and skipped tickets will be cleared.")) return;
  state.nextNum = 1;
  state.nowServing = null;
  state.waiting = [];
  state.served = [];
  state.skipped = [];
  state.status = "OPEN";
  publishState();
});

el("walkInForm")?.addEventListener("submit", (e) => {
  e.preventDefault();
  handleAssignTicket(
    el("walkInNameInput").value,
    el("walkInPhoneInput").value,
    el("walkInNoteInput").value
  );
  el("walkInNameInput").value = "";
  el("walkInPhoneInput").value = "";
  el("walkInNoteInput").value = "";
  publishState();
});

el("btnSimCustomer")?.addEventListener("click", () => {
  window.open(getJoinUrl(state.laneId), "_blank", "noopener");
});

el("btnCopyUrl")?.addEventListener("click", () => {
  navigator.clipboard?.writeText(el("joinUrlDisplay").value);
  el("copyUrlLabel").textContent = "Copied!";
  setTimeout(() => { el("copyUrlLabel").textContent = "Copy Join Link"; }, 1400);
});

el("btnSoundToggle")?.addEventListener("click", () => {
  soundEnabled = !soundEnabled;
  el("soundBtnLabel").textContent = soundEnabled ? "Alert: On" : "Alert: Off";
});

el("btnLeaveQueue")?.addEventListener("click", async () => {
  if (!state.laneId) return;
  const ticketToLeave = myTicket;
  const leaveBtn = el("btnLeaveQueue");
  const leaveLabel = el("leaveBtnLabel");

  leaveBtn.disabled = true;
  leaveLabel.textContent = "Leaving...";

  hasLeftQueue = true;
  hasSubmittedContact = false;
  myContactName = "";
  myContactPhone = "";
  myContactNote = "";
  leftTicketNumber = ticketToLeave;
  myTicket = null;
  cleanupSyncListeners();

  try {
    sessionStorage.removeItem("qf_ticket_" + state.laneId);
    sessionStorage.removeItem("qf_client_" + state.laneId);
    sessionStorage.removeItem("qf_contact_done_" + state.laneId);
    sessionStorage.removeItem("qf_contact_name_" + state.laneId);
    sessionStorage.removeItem("qf_contact_phone_" + state.laneId);
    sessionStorage.removeItem("qf_contact_note_" + state.laneId);
    if (clientId) localStorage.removeItem("qf_ticket_" + state.laneId + "_" + clientId);
  } catch (_) {}

  renderCustomer();

  leaveBtn.disabled = false;
  leaveLabel.textContent = "Leave Queue";

  if (ticketToLeave) {
    const leaveAct = {
      reqId: "leave_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
      reqType: "LEAVE_QUEUE",
      ticket: ticketToLeave,
      laneId: state.laneId
    };
    pushLocalQueueAction(state.laneId, leaveAct);
    if (broadcastChannel) {
      try { broadcastChannel.postMessage({ type: "LEAVE_QUEUE", ticket: ticketToLeave }); } catch (_) {}
    }
    if (sb) {
      try {
        await sb.rpc("qf_leave_queue", { p_lane_id: state.laneId, p_client_id: clientId, p_req_id: leaveAct.reqId });
      } catch (_) {}
    }
  }
});

el("btnRejoinQueue")?.addEventListener("click", () => {
  if (!state.laneId) return;
  el("custNoteInput").value = "";
  startCustomer(state.laneId, true);
});

el("btnKiosk")?.addEventListener("click", () => {
  if (!state.laneId) return;
  window.open(getKioskUrl(state.laneId), "_blank", "noopener");
});

el("btnExport")?.addEventListener("click", () => {
  const rows = [
    ["Ticket", "Name", "Phone", "Note", "Outcome", "Timestamp"],
    ...state.served.map((s) => [s.ticket, s.name || "", s.phone || "", s.note || "", "SERVED", new Date(s.servedAt || Date.now()).toISOString()]),
    ...state.skipped.map((s) => [s.ticket, s.name || "", s.phone || "", s.note || "", "NO_SHOW", new Date(s.skippedAt || Date.now()).toISOString()]),
    ...state.waiting.map((w) => [w.ticket, w.name || "", w.phone || "", w.note || "", "WAITING", new Date(w.joinedAt || Date.now()).toISOString()])
  ];
  const csv = rows.map((r) => r.map((v) => '"' + String(v).replace(/"/g, '""') + '"').join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = (state.laneId || "queue") + "-session.csv";
  a.click();
  URL.revokeObjectURL(url);
});

el("btnHome")?.addEventListener("click", () => {
  mode = null;
  hasLeftQueue = false;
  cleanupSyncListeners();
  el("btnKiosk").classList.add("hidden");
  el("btnExport").classList.add("hidden");
  showView("viewRole");
  setStatus("Standby • Ready", "amber");
});

(function setupResume() {
  if (initialLaneParam) return;
  let saved = null;
  try {
    const id = localStorage.getItem("qf_last_admin_lane");
    saved = id ? JSON.parse(localStorage.getItem("qf_admin_" + id) || "null") : null;
  } catch (_) {}
  if (!saved || !saved.laneId) return;
  el("resumeLaneName").textContent = (saved.name || "Lane") + " (" + saved.laneId + ")";
  el("resumeBanner").classList.remove("hidden");
  el("btnResumeLane").addEventListener("click", () => {
    state = { graceLimit: 10, ...saved };
    mode = "admin";
    activeAdminTab = "waiting";
    el("resumeBanner").classList.add("hidden");
    showView("viewAdmin");
    setAdminTab("waiting");
    el("btnKiosk").classList.remove("hidden");
    el("btnExport").classList.remove("hidden");
    renderAdmin();
    startHost(saved.laneId);
  });
  el("btnDismissLane").addEventListener("click", () => {
    try { localStorage.removeItem("qf_admin_" + saved.laneId); localStorage.removeItem("qf_last_admin_lane"); } catch (_) {}
    el("resumeBanner").classList.add("hidden");
  });
})();

try {
  if (initialLaneParam && initialViewParam === "kiosk") {
    startKiosk(initialLaneParam);
  } else if (initialLaneParam) {
    startCustomer(initialLaneParam);
  } else {
    showView("viewRole");
  }
} catch (_) {
  showView("viewRole");
}

// Unlock audio on first tap so the "your turn" chime works on iOS/Safari.
document.addEventListener("pointerdown", () => {
  try {
    const A = window.AudioContext || window.webkitAudioContext;
    if (A) { audioCtx = audioCtx || new A(); audioCtx.resume?.(); }
  } catch (_) {}
}, { once: true });
