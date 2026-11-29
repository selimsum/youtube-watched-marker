"use strict";

const PAGE_MENU_ID = "mark-youtube-page-watched";
const LINK_MENU_ID = "mark-youtube-link-watched";
const MENU_IDS = [PAGE_MENU_ID, LINK_MENU_ID];
const STORAGE_KEY = "watchQueue";
const PLAYLIST_JOB_KEY = "playlistJob";
const WORKER_MODE_KEY = "workerMode";
const WORKER_WINDOW_BOUNDS_KEY = "workerWindowBounds";
const PLAYBACK_SECONDS_KEY = "playbackSeconds";
const SEEK_FROM_END_SECONDS_KEY = "seekFromEndSeconds";
const QUEUE_PAUSED_KEY = "queuePaused";
const MAX_QUEUE_SIZE_KEY = "maxQueueSize";
const MAX_SAVED_QUEUE_ITEMS_KEY = "maxSavedQueueItems";
const WAITING_FOR_DIRECT_OPEN_KEY = "waitingForDirectOpen";
const DEFAULT_PLAYBACK_SECONDS = 5;
const DEFAULT_SEEK_FROM_END_SECONDS = 30;
const DEFAULT_QUEUE_PAUSED = false;
const DEFAULT_MAX_QUEUE_SIZE = 20;
const MAX_QUEUE_SIZE_LIMIT = 500;
// Keeps at most 100 saved items by default; 0 restores the old behaviour of
// keeping the full history.
const DEFAULT_MAX_SAVED_QUEUE_ITEMS = 100;
const MAX_SAVED_QUEUE_ITEMS_LIMIT = 2000;
const WORKER_TIMEOUT_BASE_MS = 35000;
const WORKER_TIMEOUT_BUFFER_MS = 15000;
const MAX_DEBUG_EVENTS = 80;
const DEFAULT_WORKER_MODE = "window";
const STOPPED_BY_USER_ERROR = "stopped-by-user";
const QUEUE_CLEARED_ERROR = "queue-cleared";
const REMOVED_BY_USER_ERROR = "removed-by-user";
const COMPLETED_STATUS_FALLBACK_MS = 2000;
const MIN_WORKER_WINDOW_SIZE = 320;
const MAX_WORKER_WINDOW_SIZE = 3840;
const PREOPEN_CLAIM_TIMEOUT_MS = 20000;
const WORKER_BOUNDS_SETTLE_ATTEMPTS = 6;
const WORKER_BOUNDS_SETTLE_INTERVAL_MS = 200;
const WORKER_BOUNDS_MATCH_TOLERANCE_PX = 8;

let activeWorker = null;
let retainedWorker = null;
let lastKnownWorkerBounds = null;
let lastContentQueueStateKey = null;
let lastWorkerAbortError = null;
let pendingPreopenedWorker = null;
let claimedPreopenedWorker = null;
let queueProcessing = false;
let queueProcessRequested = false;
let backgroundStartPromise = null;
let contextMenuRegisterChain = Promise.resolve();
let queueItemCounter = 0;

const extensionApi = getExtensionApi();

function getCandidateUrls(info, tab) {
  return [
    info.linkUrl,
    info.srcUrl,
    info.frameUrl,
    info.pageUrl,
    tab && tab.url
  ].filter(Boolean);
}

function createQueueItem(videoId, sourceUrl, title, extra) {
  return {
    id: `${videoId}:${Date.now()}:${++queueItemCounter}`,
    videoId,
    title: cleanTitle(title),
    sourceUrl,
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    debugEvents: [],
    ...(extra || {})
  };
}

function cleanTitle(title) {
  if (!title || typeof title !== "string") {
    return "";
  }

  return title.replace(/\s+/g, " ").replace(/ - YouTube$/, "").trim();
}

let queueCache = null;
// Refreshed by getSettings(). Keeping it local lets setQueue decide about the
// cap synchronously, so a queue write stays as atomic as it was before.
let savedQueueLimit = DEFAULT_MAX_SAVED_QUEUE_ITEMS;

async function getQueue() {
  if (queueCache) {
    return queueCache;
  }

  const result = await extensionApi.storage.local.get(STORAGE_KEY);
  queueCache = Array.isArray(result[STORAGE_KEY]) ? result[STORAGE_KEY] : [];

  return queueCache;
}

async function getSettings() {
  const result = await extensionApi.storage.local.get([
    WORKER_MODE_KEY,
    WORKER_WINDOW_BOUNDS_KEY,
    PLAYBACK_SECONDS_KEY,
    SEEK_FROM_END_SECONDS_KEY,
    QUEUE_PAUSED_KEY,
    MAX_QUEUE_SIZE_KEY,
    MAX_SAVED_QUEUE_ITEMS_KEY,
    WAITING_FOR_DIRECT_OPEN_KEY
  ]);

  savedQueueLimit = normalizeSettingNumber(
    result[MAX_SAVED_QUEUE_ITEMS_KEY],
    DEFAULT_MAX_SAVED_QUEUE_ITEMS,
    0,
    MAX_SAVED_QUEUE_ITEMS_LIMIT
  );

  return {
    workerMode: result[WORKER_MODE_KEY] || DEFAULT_WORKER_MODE,
    workerWindowBounds: result[WORKER_WINDOW_BOUNDS_KEY] || null,
    playbackSeconds: normalizeSettingNumber(
      result[PLAYBACK_SECONDS_KEY],
      DEFAULT_PLAYBACK_SECONDS,
      1,
      30
    ),
    seekFromEndSeconds: normalizeSettingNumber(
      result[SEEK_FROM_END_SECONDS_KEY],
      DEFAULT_SEEK_FROM_END_SECONDS,
      1,
      120
    ),
    queuePaused: typeof result[QUEUE_PAUSED_KEY] === "boolean"
      ? result[QUEUE_PAUSED_KEY]
      : DEFAULT_QUEUE_PAUSED,
    maxQueueSize: normalizeSettingNumber(
      result[MAX_QUEUE_SIZE_KEY],
      DEFAULT_MAX_QUEUE_SIZE,
      1,
      MAX_QUEUE_SIZE_LIMIT
    ),
    maxSavedQueueItems: savedQueueLimit,
    waitingForDirectOpen: typeof result[WAITING_FOR_DIRECT_OPEN_KEY] === "boolean"
      ? result[WAITING_FOR_DIRECT_OPEN_KEY]
      : false
  };
}

function normalizeSettingNumber(value, fallback, minimum, maximum) {
  const numberValue = Number(value);

  if (!Number.isFinite(numberValue)) {
    return fallback;
  }

  return Math.max(minimum, Math.min(maximum, Math.round(numberValue)));
}

async function updateSettings(patch) {
  const nextValues = {};

  if (Object.prototype.hasOwnProperty.call(patch, "workerMode")) {
    nextValues[WORKER_MODE_KEY] = patch.workerMode === "tab" ? "tab" : "window";
  }

  if (Object.prototype.hasOwnProperty.call(patch, "playbackSeconds")) {
    nextValues[PLAYBACK_SECONDS_KEY] = normalizeSettingNumber(
      patch.playbackSeconds,
      DEFAULT_PLAYBACK_SECONDS,
      1,
      30
    );
  }

  if (Object.prototype.hasOwnProperty.call(patch, "seekFromEndSeconds")) {
    nextValues[SEEK_FROM_END_SECONDS_KEY] = normalizeSettingNumber(
      patch.seekFromEndSeconds,
      DEFAULT_SEEK_FROM_END_SECONDS,
      1,
      120
    );
  }

  if (Object.prototype.hasOwnProperty.call(patch, "queuePaused")) {
    nextValues[QUEUE_PAUSED_KEY] = Boolean(patch.queuePaused);
  }

  if (Object.prototype.hasOwnProperty.call(patch, "maxQueueSize")) {
    nextValues[MAX_QUEUE_SIZE_KEY] = normalizeSettingNumber(
      patch.maxQueueSize,
      DEFAULT_MAX_QUEUE_SIZE,
      1,
      MAX_QUEUE_SIZE_LIMIT
    );
  }

  if (Object.prototype.hasOwnProperty.call(patch, "maxSavedQueueItems")) {
    nextValues[MAX_SAVED_QUEUE_ITEMS_KEY] = normalizeSettingNumber(
      patch.maxSavedQueueItems,
      DEFAULT_MAX_SAVED_QUEUE_ITEMS,
      0,
      MAX_SAVED_QUEUE_ITEMS_LIMIT
    );
  }

  if (Object.prototype.hasOwnProperty.call(patch, "waitingForDirectOpen")) {
    nextValues[WAITING_FOR_DIRECT_OPEN_KEY] = Boolean(patch.waitingForDirectOpen);
  }

  if (Object.keys(nextValues).length) {
    await extensionApi.storage.local.set(nextValues);
  }

  return getSettings();
}

async function resetWorkerWindowBounds() {
  await extensionApi.storage.local.remove(WORKER_WINDOW_BOUNDS_KEY);
}

// Every queue write passes through here, so the saved-history cap cannot be
// bypassed by an enqueue, a status change or a retry.
async function setQueue(queue) {
  const nextQueue = trimSavedQueue(queue);
  queueCache = nextQueue;
  await extensionApi.storage.local.set({ [STORAGE_KEY]: nextQueue });
  return nextQueue;
}

// "Older" means the finished item was last touched longest ago. Pending and
// running items are never removed: they still have work to do, so the queue may
// legitimately sit above the cap while a batch is being processed.
function trimSavedQueue(queue) {
  const limit = savedQueueLimit;

  if (!limit || queue.length <= limit) {
    return queue;
  }

  const liveWorkerId = activeWorker && activeWorker.itemId;
  const removable = [];

  for (let index = 0; index < queue.length; index += 1) {
    const item = queue[index];

    if (
      item.status !== "pending" &&
      item.status !== "running" &&
      item.id !== liveWorkerId
    ) {
      removable.push({
        id: item.id,
        index,
        at: getQueueItemRecency(item)
      });
    }
  }

  const removeCount = Math.min(removable.length, queue.length - limit);

  if (!removeCount) {
    return queue;
  }

  removable.sort((left, right) => left.at - right.at || left.index - right.index);
  const removedIds = new Set(removable.slice(0, removeCount).map((entry) => entry.id));

  return queue.filter((item) => !removedIds.has(item.id));
}

function getQueueItemRecency(item) {
  const parsed = Date.parse(item.completedAt || item.updatedAt || item.createdAt || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

// Applies a newly lowered cap to the queue that is already in storage, and also
// cleans up an oversized queue left behind by an older version at startup.
async function enforceSavedQueueLimit() {
  const queue = await getQueue();
  const settings = await getSettings();

  if (!settings.maxSavedQueueItems || queue.length <= settings.maxSavedQueueItems) {
    return false;
  }

  const nextQueue = await setQueue(queue);

  if (nextQueue.length === queue.length) {
    return false;
  }

  await notifyQueueUpdated();
  return true;
}

// undefined means "not read yet"; null means "no playlist job".
let playlistJobCache;
let playlistFeedInFlight = null;

async function getPlaylistJob() {
  if (playlistJobCache !== undefined) {
    return playlistJobCache;
  }

  const result = await extensionApi.storage.local.get(PLAYLIST_JOB_KEY);
  playlistJobCache = result[PLAYLIST_JOB_KEY] || null;

  return playlistJobCache;
}

async function setPlaylistJob(job) {
  playlistJobCache = job;

  if (job) {
    await extensionApi.storage.local.set({ [PLAYLIST_JOB_KEY]: job });
  } else {
    await extensionApi.storage.local.remove(PLAYLIST_JOB_KEY);
  }
}

async function startPlaylistJob(playlist) {
  const playlistId = playlist && playlist.playlistId;
  const videos = playlist && playlist.videos;

  if (!playlistId || !Array.isArray(videos) || !videos.length) {
    return {
      ok: false,
      error: "empty-playlist"
    };
  }

  const seen = new Set();
  const backlog = [];

  for (const video of videos) {
    const videoId = video && video.videoId;

    if (!videoId || seen.has(videoId)) {
      continue;
    }

    seen.add(videoId);
    backlog.push({
      videoId,
      url: video.url,
      title: cleanTitle(video.title)
    });
  }

  if (!backlog.length) {
    return {
      ok: false,
      error: "empty-playlist"
    };
  }

  await setPlaylistJob({
    playlistId,
    playlistUrl: playlist.playlistUrl || buildPlaylistUrl(playlistId),
    title: cleanTitle(playlist.title),
    total: backlog.length,
    videos: backlog,
    completedCount: 0,
    failedCount: 0,
    startedAt: new Date().toISOString()
  });
  await feedPlaylistJob();
  await notifyQueueUpdated();

  return {
    ok: true,
    playlistJob: await getPlaylistJob(),
    queue: await getQueue()
  };
}

// A playlist can hold far more videos than maxQueueSize allows, so the rest wait
// in a stored backlog and slide into the queue as running items finish.
async function runPlaylistFeed() {
  const job = await getPlaylistJob();

  if (!job || !job.videos.length) {
    return 0;
  }

  const queue = await getQueue();
  const settings = await getSettings();
  const activeVideoIds = new Set();

  for (const item of queue) {
    if (item.status === "pending" || item.status === "running") {
      activeVideoIds.add(item.videoId);
    }
  }

  let availableSlots = Math.max(0, settings.maxQueueSize - getActiveQueueCount(queue));
  const createdItems = [];
  const remaining = [];

  for (const video of job.videos) {
    // Already pending or running, so it will be marked anyway. Drop it from the
    // backlog instead of deferring it, or it would be queued a second time once
    // the first copy finishes.
    if (activeVideoIds.has(video.videoId)) {
      continue;
    }

    if (availableSlots <= 0) {
      remaining.push(video);
      continue;
    }

    activeVideoIds.add(video.videoId);
    availableSlots -= 1;
    createdItems.push(createQueueItem(video.videoId, video.url, video.title, {
      source: "playlist",
      playlistId: job.playlistId,
      playlistUrl: job.playlistUrl
    }));
  }

  if (remaining.length === job.videos.length) {
    return 0;
  }

  if (createdItems.length) {
    await setQueue([...queue, ...createdItems]);
  }

  await setPlaylistJob({
    ...job,
    videos: remaining
  });

  return createdItems.length;
}

// processQueue runs from several places without awaiting, so two feeds could
// otherwise read the same backlog and count the same videos twice.
function feedPlaylistJob() {
  if (!playlistFeedInFlight) {
    playlistFeedInFlight = runPlaylistFeed().finally(() => {
      playlistFeedInFlight = null;
    });
  }

  return playlistFeedInFlight;
}

// Progress lives on the job rather than being derived from the queue, because
// the saved-history cap removes finished items while a long playlist is running.
async function recordPlaylistItemOutcome(item, succeeded) {
  const job = await getPlaylistJob();

  if (!job || !item.playlistId || job.playlistId !== item.playlistId) {
    return;
  }

  await setPlaylistJob({
    ...job,
    completedCount: (job.completedCount || 0) + (succeeded ? 1 : 0),
    failedCount: (job.failedCount || 0) + (succeeded ? 0 : 1)
  });
}

async function cancelPlaylistJob() {
  await setPlaylistJob(null);
  await notifyQueueUpdated();
}

function beginPreopenWorker(workerUrl) {
  const previous = pendingPreopenedWorker;

  if (previous) {
    previous.state = "closed";
    pendingPreopenedWorker = null;

    if (previous.windowId) {
      closeWorkerQuietly({
        windowId: previous.windowId,
        tabId: previous.tabId,
        ownsWindow: true
      }).catch(() => {});
    }
  }

  const record = {
    workerUrl,
    windowId: null,
    tabId: null,
    tab: null,
    requestedBounds: null,
    createPromise: null,
    state: "pending"
  };
  pendingPreopenedWorker = record;

  record.createPromise = getSettings()
    .then((settings) => {
      if (record.state === "closed" || settings.workerMode !== "window") {
        if (pendingPreopenedWorker === record) {
          pendingPreopenedWorker = null;
        }
        record.state = "closed";
        return null;
      }

      return createWorkerWindow(workerUrl);
    })
    .then((worker) => {
      if (!worker) {
        return null;
      }

      record.windowId = worker.windowId;
      record.tab = worker.tab || null;
      record.tabId = worker.tab && worker.tab.id;
      record.requestedBounds = worker.requestedBounds || null;

      if (record.state === "closed") {
        return closeWorkerQuietly({
          windowId: record.windowId,
          tabId: record.tabId,
          ownsWindow: true
        }).then(() => null);
      }

      return worker;
    })
    .catch(() => null);

  // The content script claims or cancels within a few hundred ms of the click;
  // this only covers a click that never produced an enqueue message.
  setTimeout(() => {
    if (record.state === "pending" && pendingPreopenedWorker === record) {
      closePreopenedWorker().catch(console.error);
    }
  }, PREOPEN_CLAIM_TIMEOUT_MS);
}

async function closePreopenedWorker() {
  const record = pendingPreopenedWorker;

  if (!record) {
    return;
  }

  pendingPreopenedWorker = null;
  record.state = "closed";

  if (record.windowId) {
    await closeWorkerQuietly({
      windowId: record.windowId,
      tabId: record.tabId,
      ownsWindow: true
    });
  }
}

async function closeClaimedPreopenedWorker() {
  const record = claimedPreopenedWorker;

  if (!record) {
    return;
  }

  claimedPreopenedWorker = null;
  record.state = "closed";

  if (record.createPromise) {
    await record.createPromise.catch(() => null);
  }

  if (record.windowId) {
    await closeWorkerQuietly({
      windowId: record.windowId,
      tabId: record.tabId,
      ownsWindow: true
    });
  }
}

function claimPreopenedWorker(workerUrl) {
  const record = pendingPreopenedWorker;

  if (!record || record.workerUrl !== workerUrl) {
    return null;
  }

  if (claimedPreopenedWorker && claimedPreopenedWorker !== record) {
    closeClaimedPreopenedWorker().catch(() => {});
  }

  pendingPreopenedWorker = null;
  record.state = "claimed";
  claimedPreopenedWorker = record;
  return record;
}

async function enqueueVideo(videoId, sourceUrl, title, extra) {
  const queue = await getQueue();
  const workerUrl = (extra && extra.openedWorkerUrl) || null;
  const existingActive = queue.find(
    (item) => (
      item.videoId === videoId &&
      ["pending", "running"].includes(item.status)
    )
  );
  const settings = await getSettings();
  const limitReached = (
    !existingActive &&
    getActiveQueueCount(queue) >= settings.maxQueueSize
  );

  // Only a pending item still reaches setupWorker, so only a pending item can
  // adopt the worker window the content script asked us to preopen. Anything
  // else leaves that window orphaned, so close it here instead.
  const adoptsWorker = Boolean(workerUrl) &&
    !limitReached &&
    (!existingActive || existingActive.status === "pending");

  if (workerUrl) {
    if (adoptsWorker) {
      claimPreopenedWorker(workerUrl);
    } else {
      await closePreopenedWorker();
    }
  }

  if (limitReached) {
    return {
      ok: false,
      error: "queue-limit-reached",
      maxQueueSize: settings.maxQueueSize,
      closeOpenedWorker: Boolean(workerUrl)
    };
  }

  if (existingActive) {
    if (!adoptsWorker) {
      return {
        item: existingActive,
        ok: true,
        created: false,
        closeOpenedWorker: Boolean(workerUrl)
      };
    }

    const updatedItem = await updateQueueItem(existingActive.id, {
      openedWorkerUrl: workerUrl,
      targetWorkerUrl: extra.targetWorkerUrl || null,
      workerStatus: null
    });
    await extensionApi.storage.local.set({
      [WAITING_FOR_DIRECT_OPEN_KEY]: false
    });

    return {
      item: updatedItem || existingActive,
      ok: true,
      created: false,
      closeOpenedWorker: false
    };
  }

  const item = createQueueItem(videoId, sourceUrl, title, extra);
  queue.push(item);
  await setQueue(queue);

  if (workerUrl) {
    await extensionApi.storage.local.set({
      [WAITING_FOR_DIRECT_OPEN_KEY]: false
    });
  }

  return {
    item,
    ok: true,
    created: true,
    closeOpenedWorker: false
  };
}

async function bulkEnqueueVideos(videos, source, channelUrl) {
  if (!Array.isArray(videos)) {
    return {
      ok: false,
      error: "invalid-videos"
    };
  }

  const queue = await getQueue();
  const settings = await getSettings();
  const activeVideoIds = new Set();
  let activeCount = 0;
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    if (item.status === "pending" || item.status === "running") {
      activeVideoIds.add(item.videoId);
      activeCount += 1;
    }
  }
  const createdItems = [];
  const seenInputIds = new Set();
  let availableSlots = Math.max(0, settings.maxQueueSize - activeCount);
  let duplicate = 0;
  let skipped = 0;
  let errors = 0;

  for (const video of videos) {
    const videoId = extractVideoIdFromUrl(video && video.url);

    if (!videoId) {
      errors += 1;
      continue;
    }

    if (activeVideoIds.has(videoId) || seenInputIds.has(videoId)) {
      duplicate += 1;
      continue;
    }

    if (availableSlots <= 0) {
      skipped += 1;
      continue;
    }

    seenInputIds.add(videoId);
    activeVideoIds.add(videoId);
    availableSlots -= 1;
    createdItems.push(createQueueItem(videoId, video.url, video.title, {
      source: source || "channel-timeframe",
      channelUrl: video.channelUrl || channelUrl || null,
      publishedAt: video.publishedAt || null,
      dateMatchPrecision: video.dateMatchPrecision || null
    }));
  }

  if (createdItems.length) {
    await setQueue([...queue, ...createdItems]);
  }

  return {
    ok: true,
    queued: createdItems.length,
    duplicate,
    skipped,
    errors,
    maxQueueSize: settings.maxQueueSize,
    queue: await getQueue()
  };
}

function getActiveQueueCount(queue) {
  let count = 0;
  for (let i = 0; i < queue.length; i++) {
    const status = queue[i].status;
    if (status === "pending" || status === "running") {
      count += 1;
    }
  }
  return count;
}

async function clearQueue() {
  await setPlaylistJob(null);
  await setQueue([]);
  await abortActiveWorker(new Error(QUEUE_CLEARED_ERROR));
  await closePreopenedWorker();
  await closeClaimedPreopenedWorker();

  if (retainedWorker) {
    await closeWorkerQuietly(retainedWorker);
    retainedWorker = null;
  }
}

async function removeQueueItem(itemId) {
  const queue = await getQueue();
  const item = queue.find((entry) => entry.id === itemId);

  if (item && activeWorker && activeWorker.itemId === item.id) {
    await abortActiveWorker(new Error(REMOVED_BY_USER_ERROR));
  }

  const latestQueue = await getQueue();
  await setQueue(latestQueue.filter((entry) => entry.id !== itemId));
}

async function retryQueueItem(itemId) {
  const queue = await getQueue();
  const settings = await getSettings();
  const activeCount = getActiveQueueCount(queue);
  let retriedItem = null;
  const updatedAt = new Date().toISOString();
  const nextQueue = queue.map((item) => {
    if (item.id !== itemId) {
      return item;
    }

    if (!["pending", "running"].includes(item.status) && activeCount >= settings.maxQueueSize) {
      retriedItem = item;
      return item;
    }

    retriedItem = {
      ...item,
      status: "pending",
      error: null,
      workerStatus: null,
      playbackMode: null,
      debugSummary: null,
      openedWorkerUrl: null,
      targetWorkerUrl: null,
      debugEvents: [],
      startedAt: null,
      completedAt: null,
      updatedAt
    };

    return retriedItem;
  });

  await setQueue(nextQueue);
  processQueue().catch(console.error);
  return retriedItem;
}

async function retryQueueByStatus(status) {
  const queue = await getQueue();
  const settings = await getSettings();
  let availableSlots = Math.max(0, settings.maxQueueSize - getActiveQueueCount(queue));
  const updatedAt = new Date().toISOString();
  let retriedCount = 0;
  const nextQueue = queue.map((item) => {
    if (item.status !== status || availableSlots <= 0) {
      return item;
    }

    retriedCount += 1;
    availableSlots -= 1;
    return {
      ...item,
      status: "pending",
      error: null,
      workerStatus: null,
      playbackMode: null,
      debugSummary: null,
      openedWorkerUrl: null,
      targetWorkerUrl: null,
      debugEvents: [],
      startedAt: null,
      completedAt: null,
      updatedAt
    };
  });

  await setQueue(nextQueue);
  processQueue().catch(console.error);
  return retriedCount;
}

async function clearQueueByStatus(status) {
  const queue = await getQueue();
  const nextQueue = queue.filter((item) => item.status !== status);
  return setQueue(nextQueue);
}

async function abortActiveWorker(error) {
  const worker = activeWorker;

  if (!worker) {
    return;
  }

  activeWorker = null;
  lastWorkerAbortError = error;
  rejectWorker(worker, error);
  await closeWorkerQuietly(worker);
}

async function stopCurrentWorker() {
  if (!activeWorker && !retainedWorker && !pendingPreopenedWorker && !claimedPreopenedWorker) {
    return false;
  }

  // Pause before aborting. runQueueItem recurses into processQueue as soon as
  // the awaited worker promise rejects, and that recursion re-reads settings;
  // persisting the pause first is what keeps the next pending item from
  // starting during teardown.
  await updateSettings({ queuePaused: true });

  await abortActiveWorker(new Error(STOPPED_BY_USER_ERROR));
  await closePreopenedWorker();
  await closeClaimedPreopenedWorker();

  if (retainedWorker) {
    await closeWorkerQuietly(retainedWorker);
    retainedWorker = null;
  }

  return true;
}

async function hasPendingQueueItems() {
  const queue = await getQueue();

  if (queue.some((entry) => entry.status === "pending")) {
    return true;
  }

  // A playlist backlog refills the queue on the next processQueue pass, so the
  // worker window is worth keeping even when the queue itself is momentarily empty.
  const job = await getPlaylistJob();
  return Boolean(job && job.videos.length);
}

async function retainWorkerForNextItem(worker) {
  if (!worker || !worker.windowId || !worker.tabId || worker.ownsWindow === false) {
    return false;
  }

  try {
    const tab = await extensionApi.tabs.get(worker.tabId);
    const workerWindow = await extensionApi.windows.get(worker.windowId);

    if (!workerWindow || workerWindow.type !== "popup" || !tab || tab.windowId !== worker.windowId) {
      retainedWorker = null;
      return false;
    }

    retainedWorker = {
      windowId: worker.windowId,
      tabId: worker.tabId,
      ownsWindow: true,
      requestedBounds: worker.requestedBounds || normalizeWorkerBounds({
        left: workerWindow.left,
        top: workerWindow.top,
        width: workerWindow.width,
        height: workerWindow.height
      })
    };
    lastKnownWorkerBounds = { ...retainedWorker.requestedBounds };
    await extensionApi.tabs.update(tab.id, {
      muted: true
    }).catch(() => {});
    return true;
  } catch {
    retainedWorker = null;
    return false;
  }
}

async function useRetainedWorkerWindow(url) {
  if (!retainedWorker || !retainedWorker.windowId || !retainedWorker.tabId) {
    return null;
  }

  const worker = retainedWorker;
  retainedWorker = null;

  let existingTab;
  let workerWindow;

  try {
    existingTab = await extensionApi.tabs.get(worker.tabId);
    workerWindow = await extensionApi.windows.get(worker.windowId);
  } catch {
    return null;
  }

  if (
    !workerWindow ||
    workerWindow.type !== "popup" ||
    !existingTab ||
    existingTab.windowId !== worker.windowId
  ) {
    return null;
  }

  try {
    const tab = await extensionApi.tabs.update(worker.tabId, {
      url,
      muted: true
    });
    await waitForTabVideoUrl(tab.id, getRequiredVideoIdFromUrl(url), 30000);

    return {
      windowId: worker.windowId,
      tab,
      requestedBounds: worker.requestedBounds,
      reused: true
    };
  } catch {
    await closeWorkerQuietly(worker);
    return null;
  }
}

async function updateQueueItem(itemId, patch, event = null) {
  const queue = await getQueue();
  const updatedAt = new Date().toISOString();
  let updatedItem = null;
  const nextQueue = queue.map((item) => {
    if (item.id !== itemId) {
      return item;
    }

    const debugEvents = Array.isArray(item.debugEvents) ? item.debugEvents : [];
    const nextDebugEvents = event && event.event
      ? [...debugEvents, { at: updatedAt, ...event }].slice(-MAX_DEBUG_EVENTS)
      : debugEvents;

    updatedItem = {
      ...item,
      ...patch,
      debugEvents: nextDebugEvents,
      updatedAt
    };

    return updatedItem;
  });

  await setQueue(nextQueue);
  return updatedItem;
}

function isWorkerWatchUrl(url) {
  const parsedUrl = normalizeUrl(url);

  return Boolean(
    parsedUrl &&
    isYouTubeHost(parsedUrl.hostname) &&
    parsedUrl.searchParams.get("ytwm_worker") === "1"
  );
}

async function muteWorkerTabIfNeeded(tabId, url) {
  if (!tabId || !isWorkerWatchUrl(url)) {
    return;
  }

  await extensionApi.tabs.update(tabId, {
    muted: true
  }).catch(() => {});
}

async function refreshBadge() {
  const queue = await getQueue();
  const settings = await getSettings();
  const pendingCount = queue.filter((item) => item.status === "pending").length;
  const runningCount = queue.filter((item) => item.status === "running").length;

  extensionApi.browserAction.setBadgeText({
    text: settings.queuePaused && (pendingCount || runningCount)
      ? "P"
      : (pendingCount || runningCount ? String(pendingCount + runningCount) : "")
  });

  extensionApi.browserAction.setBadgeBackgroundColor({
    color: settings.queuePaused ? "#64748b" : "#c2410c"
  });
}

function notifyPopup(message) {
  extensionApi.runtime.sendMessage(message).catch(() => {
    // No popup is listening. That is expected most of the time.
  });
}

async function notifyQueueUpdated(extra) {
  await refreshBadge();
  await notifyContentQueueState();
  notifyPopup({
    type: "queue-updated",
    ...(extra || {})
  });
}

async function notifyContentQueueState() {
  const queue = await getQueue();
  const settings = await getSettings();
  const state = {
    type: "queue-state",
    workerMode: settings.workerMode,
    activeCount: getActiveQueueCount(queue),
    hasActiveWorker: Boolean(activeWorker || retainedWorker),
    queuePaused: settings.queuePaused,
    waitingForDirectOpen: settings.waitingForDirectOpen
  };
  const stateKey = JSON.stringify([
    state.workerMode,
    state.activeCount,
    state.hasActiveWorker,
    state.queuePaused,
    state.waitingForDirectOpen
  ]);

  // Newly opened YouTube tabs bootstrap themselves via get-queue-state, so an
  // unchanged state never needs a broadcast.
  if (stateKey === lastContentQueueStateKey) {
    return;
  }

  lastContentQueueStateKey = stateKey;

  const tabs = await extensionApi.tabs.query({
    url: [
      "*://www.youtube.com/*",
      "*://m.youtube.com/*"
    ]
  });

  await Promise.all(tabs.map((tab) => (
    extensionApi.tabs.sendMessage(tab.id, state).catch(() => {})
  )));
}

async function handleMenuClick(info, tab) {
  for (const candidateUrl of getCandidateUrls(info, tab)) {
    const videoId = extractVideoIdFromUrl(candidateUrl);

    if (videoId) {
      const title = tab && candidateUrl === tab.url ? tab.title : "";
      const result = await enqueueVideo(videoId, candidateUrl, title);

      if (!result.ok) {
        return;
      }

      await notifyQueueUpdated({
        item: result.item,
        created: result.created
      });
      processQueue().catch(console.error);
      return;
    }
  }
}

async function handleRuntimeMessage(message, sender) {
  if (!message || typeof message.type !== "string") {
    return undefined;
  }

  if (message.type === "preopen-worker") {
    // Content script capture handler detected a click on our menu item,
    // but Firefox blocks window.open() from capture-phase content script listeners.
    // The background creates the window instead.
    beginPreopenWorker(message.workerUrl);
    return undefined;
  }

  if (message.type === "cancel-preopen-worker") {
    await closePreopenedWorker();
    return {
      ok: true
    };
  }

  if (message.type === "enqueue-video-url") {
    const videoId = extractVideoIdFromUrl(message.url);

    if (!videoId) {
      return {
        ok: false,
        error: "unsupported-url"
      };
    }

    const result = await enqueueVideo(videoId, message.url, message.title);

    if (!result.ok) {
      return result;
    }

    await notifyQueueUpdated({
      item: result.item,
      created: result.created
    });
    processQueue().catch(console.error);

    return {
      ok: true,
      item: result.item,
      created: result.created
    };
  }

  if (message.type === "enqueue-video-url-with-opened-worker") {
    const videoId = extractVideoIdFromUrl(message.url);

    if (!videoId) {
      return {
        ok: false,
        error: "unsupported-url"
      };
    }

    const expectedWorkerUrl = buildWatchUrl(videoId);
    const result = await enqueueVideo(videoId, message.url, message.title, {
      openedWorkerUrl: message.openedWorkerUrl || message.workerUrl || expectedWorkerUrl,
      targetWorkerUrl: message.workerUrl || expectedWorkerUrl
    });

    if (!result.ok) {
      return result;
    }

    await notifyQueueUpdated({
      item: result.item,
      created: result.created
    });
    processQueue().catch(console.error);

    return {
      ok: true,
      item: result.item,
      created: result.created
    };
  }

  if (message.type === "bulk-enqueue-video-urls") {
    const result = await bulkEnqueueVideos(
      message.videos,
      message.source,
      message.channelUrl
    );

    if (!result.ok) {
      return result;
    }

    await notifyQueueUpdated();
    processQueue().catch(console.error);
    return result;
  }

  if (message.type === "start-playlist-job") {
    const result = await startPlaylistJob(message);

    if (result.ok) {
      processQueue().catch(console.error);
    }

    return result;
  }

  if (message.type === "cancel-playlist-job") {
    await cancelPlaylistJob();
    return {
      ok: true,
      playlistJob: null,
      queue: await getQueue()
    };
  }

  if (message.type === "get-queue") {
    return {
      queue: await getQueue(),
      playlistJob: await getPlaylistJob()
    };
  }

  if (message.type === "get-queue-state") {
    const queue = await getQueue();
    const settings = await getSettings();

    return {
      workerMode: settings.workerMode,
      activeCount: getActiveQueueCount(queue),
      hasActiveWorker: Boolean(activeWorker || retainedWorker),
      queuePaused: settings.queuePaused,
      waitingForDirectOpen: settings.waitingForDirectOpen
    };
  }

  if (message.type === "get-settings") {
    return {
      settings: await getSettings()
    };
  }

  if (message.type === "update-settings") {
    const settings = await updateSettings(message.settings || {});

    // Lowering the cap should take effect immediately, not only on the next
    // queue write.
    if (Object.prototype.hasOwnProperty.call(message.settings || {}, "maxSavedQueueItems")) {
      await enforceSavedQueueLimit();
    }

    await notifyContentQueueState();

    if (!settings.queuePaused) {
      processQueue().catch(console.error);
    }

    return {
      settings
    };
  }

  if (message.type === "reset-worker-window-bounds") {
    await resetWorkerWindowBounds();
    return {
      settings: await getSettings()
    };
  }

  if (message.type === "save-current-worker-window-bounds") {
    const result = await saveCurrentWorkerWindowBounds();
    return {
      ok: result.ok,
      error: result.error || null,
      settings: await getSettings()
    };
  }

  if (message.type === "clear-queue") {
    await clearQueue();
    await notifyQueueUpdated();
    return {
      queue: []
    };
  }

  if (message.type === "clear-completed") {
    const queue = await clearQueueByStatus("completed");
    await notifyQueueUpdated();
    return {
      queue
    };
  }

  if (message.type === "clear-failed") {
    const queue = await clearQueueByStatus("failed");
    await notifyQueueUpdated();
    return {
      queue
    };
  }

  if (message.type === "retry-failed") {
    await retryQueueByStatus("failed");
    await notifyQueueUpdated();
    return {
      queue: await getQueue()
    };
  }

  if (message.type === "stop-worker") {
    const stopped = await stopCurrentWorker();
    await notifyQueueUpdated();
    return {
      ok: true,
      stopped,
      settings: await getSettings(),
      queue: await getQueue()
    };
  }

  if (message.type === "get-debug-export") {
    return {
      exportedAt: new Date().toISOString(),
      settings: await getSettings(),
      playlistJob: await getPlaylistJob(),
      queue: await getQueue()
    };
  }

  if (message.type === "remove-queue-item") {
    await removeQueueItem(message.itemId);
    await notifyQueueUpdated();
    return {
      ok: true,
      queue: await getQueue()
    };
  }

  if (message.type === "retry-queue-item") {
    const item = await retryQueueItem(message.itemId);
    await notifyQueueUpdated({ item });
    return {
      ok: true,
      item,
      queue: await getQueue()
    };
  }

  if (message.type === "focus-worker-tab") {
    if (isMessageFromActiveWorker(message, sender)) {
      await focusWorkerTab();
    }
    return {
      ok: true
    };
  }

  if (message.type === "release-worker-tab") {
    if (isMessageFromActiveWorker(message, sender)) {
      await releaseWorkerTab();
    }
    return {
      ok: true
    };
  }

  if (message.type === "worker-result") {
    handleWorkerResult(message);
    return {
      ok: true
    };
  }

  if (message.type === "worker-status") {
    handleWorkerStatus(message);
    return {
      ok: true
    };
  }

  return undefined;
}

function withTimeout(promise, timeoutMs, errorMessage) {
  let timeoutId;
  const timeout = new Promise((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(
        typeof errorMessage === "function" ? errorMessage() : errorMessage
      ));
    }, timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timeoutId);
  });
}

async function closeTabQuietly(tabId) {
  try {
    await extensionApi.tabs.remove(tabId);
  } catch {
    // The tab may already be gone.
  }
}

async function isPopupWindow(windowId) {
  if (!windowId) {
    return false;
  }

  try {
    const win = await extensionApi.windows.get(windowId);
    return Boolean(win && win.type === "popup");
  } catch {
    return false;
  }
}

async function closeWorkerQuietly(worker) {
  if (!worker) {
    return;
  }

  if (worker.tabId) {
    await stopWorkerPlaybackQuietly(worker.tabId);
  }

  if (worker.windowId && worker.ownsWindow !== false) {
    const win = await extensionApi.windows.get(worker.windowId).catch(() => null);

    if (win && win.type === "popup") {
      await rememberWorkerWindowBounds(worker);

      try {
        await extensionApi.windows.remove(worker.windowId);
        return;
      } catch {
        // Fall back to tab removal below when the window is already gone.
      }
    } else if (win) {
      return;
    }
  }

  if (worker.tabId) {
    if (worker.ownsWindow === false) {
      await closeTabQuietly(worker.tabId);
      return;
    }

    const tab = await extensionApi.tabs.get(worker.tabId).catch(() => null);

    if (!tab) {
      return;
    }

    const tabWin = tab.windowId
      ? await extensionApi.windows.get(tab.windowId).catch(() => null)
      : null;

    if ((tabWin && tabWin.type === "popup") || isWorkerWatchUrl(tab.url || tab.pendingUrl)) {
      await closeTabQuietly(worker.tabId);
    }
  }
}

async function stopWorkerPlaybackQuietly(tabId) {
  try {
    await extensionApi.tabs.sendMessage(tabId, {
      type: "stop-watch-simulation"
    });
  } catch {
    // The worker content script may not be loaded or may already be gone.
  }

  try {
    await extensionApi.tabs.executeScript(tabId, {
      file: "src/stop-videos.js",
      runAt: "document_idle"
    });
  } catch {
    // The tab may be closing or no longer scriptable.
  }
}

async function getWorkerWindowBounds() {
  const result = await extensionApi.storage.local.get(WORKER_WINDOW_BOUNDS_KEY);
  const saved = result[WORKER_WINDOW_BOUNDS_KEY];

  if (!saved) {
    // No saved position yet, so let the browser place the window. Any hardcoded
    // coordinate would land off-screen on machines with a different layout.
    return {
      ...DEFAULT_WORKER_WINDOW_SIZE,
      left: null,
      top: null
    };
  }

  // Trust the saved position as-is. Firefox pulls a window back onto an
  // attached display when the coordinates are unreachable, and the readback in
  // rememberWorkerWindowBounds then records that corrected position.
  return normalizeWorkerBounds(saved);
}

function normalizeWindowPosition(value) {
  const numberValue = Number(value);

  if (!Number.isFinite(numberValue)) {
    return null;
  }

  return Math.round(numberValue);
}

function normalizeWorkerWindowSize(value, fallback) {
  const numberValue = Number(value);

  if (!Number.isFinite(numberValue)) {
    return fallback;
  }

  return Math.min(
    Math.max(Math.round(numberValue), MIN_WORKER_WINDOW_SIZE),
    MAX_WORKER_WINDOW_SIZE
  );
}

async function rememberWorkerWindowBounds(worker) {
  try {
    let actualBounds;
    try {
      const workerWindow = await extensionApi.windows.get(worker.windowId);
      actualBounds = normalizeWorkerBounds({
        left: workerWindow.left,
        top: workerWindow.top,
        width: workerWindow.width,
        height: workerWindow.height
      });
    } catch {
      if (!lastKnownWorkerBounds || !Number.isFinite(lastKnownWorkerBounds.left)) {
        return;
      }
      actualBounds = normalizeWorkerBounds(lastKnownWorkerBounds);
    }

    await extensionApi.storage.local.set({
      [WORKER_WINDOW_BOUNDS_KEY]: actualBounds
    });
    lastKnownWorkerBounds = null;
    await updateQueueItem(worker.itemId, {}, {
      event: `window-bounds-saved-${formatBounds(actualBounds)}`,
      elapsedMs: null
    }).catch(() => {});
  } catch {
    // The worker window may already be closed.
  }
}

async function saveCurrentWorkerWindowBounds() {
  const workerWindowId = await findCurrentWorkerWindowId();

  if (!workerWindowId) {
    return {
      ok: false,
      error: "no-worker-window-found"
    };
  }

  const workerWindow = await extensionApi.windows.get(workerWindowId);
  const bounds = normalizeWorkerBounds({
    left: workerWindow.left,
    top: workerWindow.top,
    width: workerWindow.width,
    height: workerWindow.height
  });
  await extensionApi.storage.local.set({
    [WORKER_WINDOW_BOUNDS_KEY]: bounds
  });

  if (activeWorker && activeWorker.itemId) {
    await updateQueueItem(activeWorker.itemId, {}, {
      event: `window-bounds-saved-current-${formatBounds(bounds)}`,
      elapsedMs: null
    }).catch(() => {});
  }

  return {
    ok: true,
    bounds
  };
}

async function findCurrentWorkerWindowId() {
  if (activeWorker && activeWorker.windowId && activeWorker.ownsWindow !== false) {
    return activeWorker.windowId;
  }

  if (retainedWorker && retainedWorker.windowId) {
    return retainedWorker.windowId;
  }

  const tabs = await extensionApi.tabs.query({
    url: [
      "*://www.youtube.com/watch*ytwm_worker=1*",
      "*://m.youtube.com/watch*ytwm_worker=1*"
    ]
  });
  const workerTab = tabs.find((tab) => tab.windowId);

  if (!workerTab) {
    return null;
  }

  try {
    const win = await extensionApi.windows.get(workerTab.windowId);
    return win && win.type === "popup" ? workerTab.windowId : null;
  } catch {
    return null;
  }
}

function normalizeWorkerBounds(bounds) {
  return {
    left: normalizeWindowPosition(bounds.left),
    top: normalizeWindowPosition(bounds.top),
    width: normalizeWorkerWindowSize(bounds.width, DEFAULT_WORKER_WINDOW_SIZE.width),
    height: normalizeWorkerWindowSize(bounds.height, DEFAULT_WORKER_WINDOW_SIZE.height)
  };
}

function formatBounds(bounds) {
  const position = Number.isFinite(bounds.left) && Number.isFinite(bounds.top)
    ? `${bounds.left},${bounds.top}`
    : "auto";

  return `${position},${bounds.width}x${bounds.height}`;
}

function buildWindowGeometry(bounds) {
  return {
    ...(Number.isFinite(bounds.left) ? { left: bounds.left } : {}),
    ...(Number.isFinite(bounds.top) ? { top: bounds.top } : {}),
    width: bounds.width,
    height: bounds.height
  };
}

async function createWorkerWindow(url) {
  const bounds = await getWorkerWindowBounds();
  lastKnownWorkerBounds = { ...bounds };
  const workerWindow = await extensionApi.windows.create({
    url,
    type: "popup",
    focused: false,
    ...buildWindowGeometry(bounds)
  });
  await forceWorkerWindowBoundsRepeatedly(workerWindow.id, bounds);
  const tab = await getWorkerWindowTab(workerWindow);

  return {
    windowId: workerWindow.id,
    tab,
    requestedBounds: bounds,
    reused: false
  };
}

async function getWorkerWindowTab(workerWindow) {
  if (workerWindow.tabs && workerWindow.tabs[0]) {
    return workerWindow.tabs[0];
  }

  const populatedWindow = await extensionApi.windows.get(workerWindow.id, {
    populate: true
  });

  return populatedWindow.tabs && populatedWindow.tabs[0];
}

async function findOpenedWorkerTab(workerUrl) {
  if (!workerUrl) {
    return null;
  }

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const tabs = await extensionApi.tabs.query({});

    for (const candidate of tabs) {
      if (
        !candidate.id ||
        !candidate.windowId ||
        !urlsMatchIgnoringEncoding(candidate.url || candidate.pendingUrl, workerUrl)
      ) {
        continue;
      }

      if (await isPopupWindow(candidate.windowId)) {
        return candidate;
      }
    }

    await delay(250);
  }

  return null;
}

function urlsMatchIgnoringEncoding(actualUrl, expectedUrl) {
  if (!actualUrl || !expectedUrl) {
    return false;
  }

  if (actualUrl === expectedUrl) {
    return true;
  }

  try {
    const actual = new URL(actualUrl);
    const expected = new URL(expectedUrl);
    return actual.href === expected.href;
  } catch {
    return false;
  }
}

async function forceWorkerWindowBoundsRepeatedly(windowId, bounds) {
  settleWorkerWindowBounds(windowId, bounds).catch(() => {});

  await delay(75);
}

// Firefox does not always honour the geometry passed to windows.create(), so
// check where the window actually landed and correct it only when it differs.
// Asserting the geometry unconditionally steals focus on every attempt and
// reverts a drag made while the worker is still starting up.
async function settleWorkerWindowBounds(windowId, bounds) {
  for (let attempt = 0; attempt < WORKER_BOUNDS_SETTLE_ATTEMPTS; attempt += 1) {
    await delay(WORKER_BOUNDS_SETTLE_INTERVAL_MS);

    const win = await extensionApi.windows.get(windowId).catch(() => null);

    // A null read means the window is already gone; stop rather than recreate
    // geometry for a dead or non-popup windowId.
    if (!win || win.type !== "popup") {
      return;
    }

    const placed = normalizeWorkerBounds(win);
    if (matchesWorkerBounds(placed, bounds)) {
      return;
    }

    await forceWorkerWindowBounds(windowId, bounds, win.state).catch(() => {});
  }
}

function matchesWorkerBounds(placed, expected) {
  const withinTolerance = (actual, target) => (
    Math.abs(actual - target) <= WORKER_BOUNDS_MATCH_TOLERANCE_PX
  );

  if (
    !withinTolerance(placed.width, expected.width) ||
    !withinTolerance(placed.height, expected.height)
  ) {
    return false;
  }

  // A null position means the browser was asked to place the window itself, so
  // there is no target coordinate to compare against.
  if (!Number.isFinite(expected.left) || !Number.isFinite(expected.top)) {
    return true;
  }

  return (
    withinTolerance(placed.left, expected.left) &&
    withinTolerance(placed.top, expected.top)
  );
}

async function forceWorkerWindowBounds(windowId, bounds, currentState) {
  if (currentState && currentState !== "normal") {
    await extensionApi.windows.update(windowId, {
      state: "normal"
    }).catch(() => {});
  }

  await extensionApi.windows.update(windowId, buildWindowGeometry(bounds));

  lastKnownWorkerBounds = { ...bounds };
}

async function waitForTabComplete(tabId, timeoutMs) {
  const initialTab = await extensionApi.tabs.get(tabId);

  if (initialTab.status === "complete") {
    return;
  }

  let cleanup = () => {};

  try {
    await withTimeout(new Promise((resolve, reject) => {
      cleanup = () => {
        extensionApi.tabs.onUpdated.removeListener(onUpdated);
        extensionApi.tabs.onRemoved.removeListener(onRemoved);
      };

      function onUpdated(updatedTabId, changeInfo) {
        if (updatedTabId === tabId && changeInfo.status === "complete") {
          cleanup();
          resolve();
        }
      }

      function onRemoved(removedTabId) {
        if (removedTabId === tabId) {
          cleanup();
          reject(new Error("worker-tab-closed"));
        }
      }

      extensionApi.tabs.onUpdated.addListener(onUpdated);
      extensionApi.tabs.onRemoved.addListener(onRemoved);
    }), timeoutMs, "tab-load-timeout");
  } finally {
    cleanup();
  }
}

function tabMatchesVideo(tab, videoId) {
  const tabUrl = (tab && (tab.pendingUrl || tab.url)) || "";
  const parsedUrl = normalizeUrl(tabUrl);

  return Boolean(
    parsedUrl &&
    isYouTubeHost(parsedUrl.hostname) &&
    parsedUrl.searchParams.get("v") === videoId
  );
}

function getRequiredVideoIdFromUrl(url) {
  const videoId = extractVideoIdFromUrl(url);

  if (!videoId) {
    throw new Error("worker-target-video-id-missing");
  }

  return videoId;
}

async function waitForTabVideoUrl(tabId, videoId, timeoutMs) {
  const initialTab = await extensionApi.tabs.get(tabId);

  if (tabMatchesVideo(initialTab, videoId)) {
    return;
  }

  let cleanup = () => {};

  try {
    await withTimeout(new Promise((resolve, reject) => {
      let pollId;
      cleanup = () => {
        clearInterval(pollId);
        extensionApi.tabs.onUpdated.removeListener(onUpdated);
        extensionApi.tabs.onRemoved.removeListener(onRemoved);
      };

      async function checkCurrentTab() {
        try {
          const currentTab = await extensionApi.tabs.get(tabId);
          if (tabMatchesVideo(currentTab, videoId)) {
            cleanup();
            resolve();
          }
        } catch (error) {
          cleanup();
          reject(error);
        }
      }

      function onUpdated(updatedTabId, _changeInfo, updatedTab) {
        if (updatedTabId === tabId && tabMatchesVideo(updatedTab, videoId)) {
          cleanup();
          resolve();
        }
      }

      function onRemoved(removedTabId) {
        if (removedTabId === tabId) {
          cleanup();
          reject(new Error("worker-tab-closed"));
        }
      }

      pollId = setInterval(() => {
        checkCurrentTab().catch(reject);
      }, 250);

      extensionApi.tabs.onUpdated.addListener(onUpdated);
      extensionApi.tabs.onRemoved.addListener(onRemoved);
      checkCurrentTab().catch(reject);
    }), timeoutMs, "tab-video-url-timeout");
  } finally {
    cleanup();
  }
}

async function injectPlayerWorker(tabId) {
  await extensionApi.tabs.executeScript(tabId, {
    file: "src/utils/extension.js",
    runAt: "document_idle"
  });
  await extensionApi.tabs.executeScript(tabId, {
    file: "src/delay.js",
    runAt: "document_idle"
  });
  await extensionApi.tabs.executeScript(tabId, {
    file: "src/player-worker.js",
    runAt: "document_idle"
  });
}

async function sendWorkerMessageWithRetry(tabId, message) {
  let lastError = null;

  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      return await extensionApi.tabs.sendMessage(tabId, message);
    } catch (error) {
      lastError = error;
      await delay(1000);
    }
  }

  throw lastError || new Error("worker-not-ready");
}

function waitForWorkerResult(itemId, timeoutMs) {
  return withTimeout(new Promise((resolve, reject) => {
    if (!activeWorker || activeWorker.itemId !== itemId) {
      reject(lastWorkerAbortError || new Error("worker-not-active"));
      return;
    }

    activeWorker.resolve = resolve;
    activeWorker.reject = reject;
  }), timeoutMs, getWorkerTimeoutMessage);
}

function getWorkerItemTimeoutMs(settings) {
  const playbackMs = normalizeSettingNumber(
    settings && settings.playbackSeconds,
    DEFAULT_PLAYBACK_SECONDS,
    1,
    30
  ) * 1000;

  return WORKER_TIMEOUT_BASE_MS + playbackMs + WORKER_TIMEOUT_BUFFER_MS;
}

function getWorkerTimeoutMessage() {
  if (activeWorker && activeWorker.lastStatus) {
    return `worker-timeout-after-${activeWorker.lastStatus}`;
  }

  return "worker-timeout";
}

function handleWorkerResult(message) {
  if (!activeWorker || activeWorker.itemId !== message.itemId) {
    return;
  }

  resolveActiveWorker(message.result || {
      ok: false,
      error: "missing-worker-result"
  });
}

function handleWorkerStatus(message) {
  if (!activeWorker || activeWorker.itemId !== message.itemId) {
    return;
  }

  const worker = activeWorker;
  worker.lastStatus = message.status;
  const playbackMode = getStatusPlaybackMode(message.status);
  updateQueueItem(message.itemId, {
    workerStatus: message.status,
    ...(playbackMode ? { playbackMode } : {})
  }, {
    event: message.status,
    elapsedMs: message.elapsedMs
  }).then((item) => notifyQueueUpdated({ item })).catch(console.error);

  if (message.status === "completed-playback" && !worker.completedFallbackTimer && !worker.resultResolved) {
    worker.completedFallbackTimer = setTimeout(() => {
      if (activeWorker === worker) {
        resolveActiveWorker({
          ok: true,
          playbackMode: getPlaybackModeFromResult(null),
          fallbackCompletedFromStatus: true
        });
      }
    }, COMPLETED_STATUS_FALLBACK_MS);
  }
}

function markWorkerSettled(worker) {
  if (!worker) {
    return false;
  }

  if (worker.completedFallbackTimer) {
    clearTimeout(worker.completedFallbackTimer);
    worker.completedFallbackTimer = null;
  }

  if (worker.resultResolved) {
    return false;
  }

  worker.resultResolved = true;
  return true;
}

function resolveActiveWorker(result) {
  if (markWorkerSettled(activeWorker) && activeWorker.resolve) {
    activeWorker.resolve(result);
  }
}

function rejectWorker(worker, error) {
  if (markWorkerSettled(worker) && worker.reject) {
    worker.reject(error);
  }
}


function getStatusPlaybackMode(status) {
  if (status === "unfocused-playback-confirmed") {
    handlePlaybackModeChange("worker-window");
    return "worker-window";
  }

  const isForegroundAssist = (
    status === "foreground-assist-started" ||
    status === "foreground-assist-releasing" ||
    status === "foreground-playback-confirmed"
  );

  if (!isForegroundAssist) {
    return undefined;
  }

  handlePlaybackModeChange("foreground-assisted");

  return "foreground-assisted";
}

function getPlaybackModeFromResult(result) {
  if (result && result.playbackMode) {
    return result.playbackMode;
  }

  if (activeWorker && activeWorker.playbackMode) {
    return activeWorker.playbackMode;
  }

  return "unknown";
}

function getDebugSummary(result) {
  const mode = getPlaybackModeFromResult(result);

  if (mode === "foreground-assisted" || mode === "worker-window") {
    return "Worker window playback was used";
  }

  return "Playback mode unknown";
}

function handlePlaybackModeChange(mode) {
  if (!activeWorker || !mode) {
    return;
  }

  activeWorker.playbackMode = mode;
}

function isMessageFromActiveWorker(message, sender) {
  if (!activeWorker) {
    return false;
  }

  if (message && message.itemId && activeWorker.itemId !== message.itemId) {
    return false;
  }

  if (sender && sender.tab && sender.tab.id && activeWorker.tabId !== sender.tab.id) {
    return false;
  }

  return true;
}

async function getActiveTab() {
  const tabs = await extensionApi.tabs.query({
    active: true,
    currentWindow: true
  });

  return tabs[0] || null;
}

async function getLastFocusedWindow() {
  if (extensionApi.windows && typeof extensionApi.windows.getLastFocused === "function") {
    try {
      return await extensionApi.windows.getLastFocused({ populate: true });
    } catch {
      return null;
    }
  }

  const activeTab = await getActiveTab().catch(() => null);
  if (!activeTab || !activeTab.windowId) {
    return null;
  }

  try {
    return await extensionApi.windows.get(activeTab.windowId);
  } catch {
    return null;
  }
}

async function focusWorkerTab() {
  if (!activeWorker || !activeWorker.tabId) {
    return;
  }

  const worker = activeWorker;
  let workerTab;

  try {
    workerTab = await extensionApi.tabs.get(worker.tabId);
  } catch {
    return;
  }

  if (!workerTab || !workerTab.id) {
    return;
  }

  const focusedWindow = await getLastFocusedWindow();

  if (
    !worker.previousWindowId &&
    focusedWindow &&
    focusedWindow.focused !== false &&
    focusedWindow.id !== workerTab.windowId
  ) {
    worker.previousWindowId = focusedWindow.id;
  }

  if (worker.ownsWindow !== false) {
    worker.previousTabId = null;

    if (workerTab.windowId) {
      await extensionApi.windows.update(workerTab.windowId, {
        focused: true
      }).catch(() => {});
    }

    if (!workerTab.active) {
      await extensionApi.tabs.update(workerTab.id, {
        active: true
      }).catch(() => {});
    }

    return;
  }

  if (!worker.previousTabId) {
    const windowTabs = await extensionApi.tabs.query({
      active: true,
      windowId: workerTab.windowId
    }).catch(() => []);
    const currentTab = windowTabs[0] || await getActiveTab().catch(() => null);
    worker.previousTabId = (
      currentTab &&
      currentTab.id !== workerTab.id &&
      currentTab.windowId === workerTab.windowId
    )
      ? currentTab.id
      : null;
  }

  if (
    workerTab.windowId &&
    (!focusedWindow || focusedWindow.id !== workerTab.windowId || focusedWindow.focused === false)
  ) {
    await extensionApi.windows.update(workerTab.windowId, {
      focused: true
    }).catch(() => {});
  }

  await extensionApi.tabs.update(workerTab.id, {
    active: true
  }).catch(() => {});
}

async function releaseWorkerTab() {
  if (!activeWorker || (!activeWorker.previousTabId && !activeWorker.previousWindowId)) {
    return;
  }

  const worker = activeWorker;
  const workerTabId = worker.tabId;
  const previousTabId = worker.previousTabId;
  const previousWindowId = worker.previousWindowId;
  worker.previousTabId = null;
  worker.previousWindowId = null;

  const workerTab = workerTabId
    ? await extensionApi.tabs.get(workerTabId).catch(() => null)
    : null;
  const workerWindow = workerTab && workerTab.windowId
    ? await extensionApi.windows.get(workerTab.windowId).catch(() => null)
    : null;

  if (
    previousWindowId &&
    workerWindow &&
    workerWindow.focused === true &&
    previousWindowId !== workerWindow.id
  ) {
    await extensionApi.windows.update(previousWindowId, {
      focused: true
    }).catch(() => {});
  }

  if (
    worker.ownsWindow === false &&
    previousTabId &&
    previousTabId !== workerTabId &&
    workerTab &&
    workerTab.active === true
  ) {
    const prevTab = await extensionApi.tabs.get(previousTabId).catch(() => null);

    if (prevTab && prevTab.windowId === workerTab.windowId) {
      await extensionApi.tabs.update(previousTabId, {
        active: true
      }).catch(() => {});
    }
  }
}

async function setupWorker(item, settings) {
  let tab = null;
  let workerWindowId = null;
  let requestedBounds = null;
  let ownsWindow = false;

  if (settings.workerMode === "window") {
    ownsWindow = true;
    const targetUrl = item.targetWorkerUrl || buildWatchUrl(item.videoId);
    let workerWindow = await useRetainedWorkerWindow(targetUrl);

    if (workerWindow) {
      await closeClaimedPreopenedWorker();
      tab = workerWindow.tab;
      workerWindowId = workerWindow.windowId;
      requestedBounds = workerWindow.requestedBounds;
      await updateQueueItem(item.id, {}, {
        event: `worker-window-reused-${formatBounds(requestedBounds)}`,
        elapsedMs: null
      }).catch(() => {});
    } else if (!item.openedWorkerUrl) {
      workerWindow = await createWorkerWindow(targetUrl);
      tab = workerWindow.tab;
      workerWindowId = workerWindow.windowId;
      requestedBounds = workerWindow.requestedBounds;
      await updateQueueItem(item.id, {}, {
        event: `worker-window-created-${formatBounds(requestedBounds)}`,
        elapsedMs: null
      }).catch(() => {});
      await extensionApi.storage.local.set({ [WAITING_FOR_DIRECT_OPEN_KEY]: false });
    } else {
      if (
        claimedPreopenedWorker &&
        urlsMatchIgnoringEncoding(claimedPreopenedWorker.workerUrl, item.openedWorkerUrl)
      ) {
        const claimed = claimedPreopenedWorker;
        claimedPreopenedWorker = null;

        if (claimed.createPromise) {
          await claimed.createPromise.catch(() => null);
        }

        if (claimed.windowId && await isPopupWindow(claimed.windowId)) {
          workerWindowId = claimed.windowId;
          const populated = await extensionApi.windows.get(workerWindowId, {
            populate: true
          }).catch(() => null);
          tab = (populated && populated.tabs && populated.tabs[0]) || claimed.tab || null;

          if (tab && tab.windowId !== workerWindowId) {
            tab = null;
          }

          if (tab) {
            if (!isWorkerWatchUrl(tab.url || tab.pendingUrl) || !urlsMatchIgnoringEncoding(tab.url || tab.pendingUrl, targetUrl)) {
              tab = await extensionApi.tabs.update(tab.id, { url: targetUrl, muted: true });
            }
            requestedBounds = claimed.requestedBounds || normalizeWorkerBounds(populated);
            await updateQueueItem(item.id, {}, {
              event: `preopened-worker-attached-${formatBounds(requestedBounds)}`,
              elapsedMs: null
            }).catch(() => {});
          }
        }
      }

      if (!tab) {
        tab = await findOpenedWorkerTab(item.openedWorkerUrl);
        if (tab) {
          workerWindowId = tab.windowId;
          if (!isWorkerWatchUrl(tab.url || tab.pendingUrl) || !urlsMatchIgnoringEncoding(tab.url || tab.pendingUrl, targetUrl)) {
            tab = await extensionApi.tabs.update(tab.id, { url: targetUrl, muted: true });
          }
          const openedWindow = await extensionApi.windows.get(workerWindowId);
          requestedBounds = normalizeWorkerBounds(openedWindow);
          await updateQueueItem(item.id, {}, {
            event: `content-window-open-attached-${formatBounds(requestedBounds)}`,
            elapsedMs: null
          }).catch(() => {});
        } else {
          workerWindow = await createWorkerWindow(targetUrl);
          tab = workerWindow.tab;
          workerWindowId = workerWindow.windowId;
          requestedBounds = workerWindow.requestedBounds;
          await updateQueueItem(item.id, {}, {
            event: `direct-window-not-found-created-${formatBounds(requestedBounds)}`,
            elapsedMs: null
          }).catch(() => {});
          await extensionApi.storage.local.set({ [WAITING_FOR_DIRECT_OPEN_KEY]: false });
        }
      }
    }
  } else {
    tab = await extensionApi.tabs.create({
      url: buildWatchUrl(item.videoId),
      active: false
    });
    workerWindowId = tab.windowId;
  }

  if (!tab || !tab.id) {
    throw new Error("worker-tab-not-found");
  }

  return {
    tab,
    workerWindowId,
    requestedBounds,
    ownsWindow
  };
}

async function finishQueueItem(item, result, settings) {
  const completedItem = await updateQueueItem(item.id, {
    status: result && result.ok ? "completed" : "failed",
    completedAt: new Date().toISOString(),
    playbackSeconds: result && result.playbackSeconds,
    seekFromEndSeconds: settings.seekFromEndSeconds,
    seekTime: result && result.seekTime,
    duration: result && result.duration,
    title: cleanTitle(result && result.title) || item.title,
    playbackMode: getPlaybackModeFromResult(result),
    debugSummary: getDebugSummary(result),
    error: result && result.ok ? null : ((result && result.error) || "worker-failed")
  });
  await recordPlaylistItemOutcome(item, Boolean(result && result.ok));
  await notifyQueueUpdated({ item: completedItem });
}

async function handleQueueItemError(item, error) {
  if (error && (error.message === QUEUE_CLEARED_ERROR || error.message === REMOVED_BY_USER_ERROR)) {
    return;
  }

  const failedItem = await updateQueueItem(item.id, {
    status: "failed",
    completedAt: new Date().toISOString(),
    playbackMode: activeWorker && activeWorker.playbackMode ? activeWorker.playbackMode : "unknown",
    debugSummary: "Worker window playback failed",
    error: error && error.message ? error.message : String(error)
  });

  if (!failedItem) {
    return;
  }

  await recordPlaylistItemOutcome(item, false);
  await notifyQueueUpdated({ item: failedItem });
}

async function cleanupWorker(worker, workerWindowId, tab, ownsWindow) {
  if (worker) {
    const settings = await getSettings();
    const shouldRetain = (
      settings.workerMode === "window" &&
      worker.ownsWindow !== false &&
      await hasPendingQueueItems() &&
      await retainWorkerForNextItem(worker)
    );

    if (!shouldRetain) {
      await closeWorkerQuietly(worker);
    }
  } else if (workerWindowId && ownsWindow) {
    await closeWorkerQuietly({ windowId: workerWindowId, tabId: tab && tab.id, ownsWindow: true });
  } else if (tab && tab.id) {
    await closeTabQuietly(tab.id);
  }

  activeWorker = null;
  await armDirectOpenForPendingWindowQueue();
}

async function runQueueItem(item) {
  let tab = null;
  let workerWindowId = null;
  let ownsWindow = false;

  try {
    const runningItem = await updateQueueItem(item.id, {
      status: "running",
      startedAt: new Date().toISOString(),
      error: null
    });
    await notifyQueueUpdated({ item: runningItem });

    const settings = await getSettings();

    const workerSetup = await setupWorker(item, settings);
    tab = workerSetup.tab;
    workerWindowId = workerSetup.workerWindowId;
    ownsWindow = workerSetup.ownsWindow;

    lastWorkerAbortError = null;
    activeWorker = {
      itemId: item.id,
      tabId: tab.id,
      windowId: workerWindowId,
      ownsWindow,
      requestedBounds: workerSetup.requestedBounds,
      lastStatus: settings.workerMode === "window" ? "window-created" : "tab-created",
      previousTabId: null,
      previousWindowId: null
    };

    await extensionApi.tabs.update(tab.id, { muted: true });
    await waitForTabVideoUrl(tab.id, item.videoId, 30000);
    await waitForTabComplete(tab.id, 45000);
    await injectPlayerWorker(tab.id);

    const startResponse = await sendWorkerMessageWithRetry(tab.id, {
      type: "start-watch-simulation",
      itemId: item.id,
      playbackSeconds: settings.playbackSeconds,
      seekFromEndSeconds: settings.seekFromEndSeconds
    });

    if (startResponse && startResponse.ok === false) {
      throw new Error((startResponse && startResponse.error) || "worker-start-failed");
    }

    const result = await waitForWorkerResult(item.id, getWorkerItemTimeoutMs(settings));
    await finishQueueItem(item, result, settings);
  } catch (error) {
    await handleQueueItemError(item, error);
  } finally {
    await cleanupWorker(activeWorker, workerWindowId, tab, ownsWindow);
  }
}

async function armDirectOpenForPendingWindowQueue() {
  const settings = await getSettings();

  if (settings.workerMode !== "window" || settings.queuePaused) {
    return;
  }

  const queue = await getQueue();
  const hasPending = queue.some((entry) => entry.status === "pending");

  await extensionApi.storage.local.set({
    [WAITING_FOR_DIRECT_OPEN_KEY]: hasPending && !retainedWorker
  });
  await notifyContentQueueState();
}

async function resetStaleRunningItems() {
  const queue = await getQueue();
  let changed = false;
  const nextQueue = queue.map((item) => {
    if (item.status !== "running") {
      return item;
    }

    changed = true;
    return {
      ...item,
      status: "pending",
      error: "reset-after-extension-reload",
      updatedAt: new Date().toISOString()
    };
  });

  if (changed) {
    await setQueue(nextQueue);
    await notifyQueueUpdated();
  }
}

async function processQueue() {
  if (queueProcessing) {
    queueProcessRequested = true;
    return;
  }

  queueProcessing = true;

  try {
    do {
      queueProcessRequested = false;

      if (await feedPlaylistJob()) {
        await notifyQueueUpdated();
      }

      if (activeWorker) {
        return;
      }

      const settings = await getSettings();

      if (settings.queuePaused) {
        await extensionApi.storage.local.set({
          [WAITING_FOR_DIRECT_OPEN_KEY]: false
        });
        await refreshBadge();
        await notifyContentQueueState();
        return;
      }

      const queue = await getQueue();
      const item = queue.find((entry) => entry.status === "pending");

      if (!item) {
        if (retainedWorker) {
          await closeWorkerQuietly(retainedWorker);
          retainedWorker = null;
        }

        await extensionApi.storage.local.set({
          [WAITING_FOR_DIRECT_OPEN_KEY]: false
        });
        await refreshBadge();
        await notifyContentQueueState();
        return;
      }

      await runQueueItem(item);
      queueProcessRequested = true;
    } while (queueProcessRequested);
  } finally {
    queueProcessing = false;
  }
}

function startBackgroundWork() {
  if (!backgroundStartPromise) {
    // Load the persisted cap before any queue write can happen.
    backgroundStartPromise = getSettings()
      .then(() => resetStaleRunningItems())
      .then(() => enforceSavedQueueLimit())
      .then(() => processQueue())
      .finally(() => {
        backgroundStartPromise = null;
      });
  }

  return backgroundStartPromise;
}

function registerContextMenu() {
  contextMenuRegisterChain = contextMenuRegisterChain
    .catch(() => {})
    .then(async () => {
      await Promise.all(
        MENU_IDS.map((menuId) => (
          extensionApi.contextMenus.remove(menuId).catch(() => {
            // The menu will not exist on first install or after some reloads.
          })
        ))
      );

      extensionApi.contextMenus.create({
        id: PAGE_MENU_ID,
        title: "Mark as watched",
        contexts: ["video"],
        documentUrlPatterns: [
          "*://www.youtube.com/*",
          "*://m.youtube.com/*",
          "*://youtu.be/*"
        ]
      });

      extensionApi.contextMenus.create({
        id: LINK_MENU_ID,
        title: "Mark as watched",
        contexts: ["link"],
        targetUrlPatterns: [
          "*://www.youtube.com/*",
          "*://m.youtube.com/*",
          "*://youtu.be/*"
        ]
      });
    });

  return contextMenuRegisterChain;
}

extensionApi.runtime.onInstalled.addListener(() => {
  registerContextMenu();
  startBackgroundWork().catch(console.error);
});

extensionApi.runtime.onStartup.addListener(() => {
  registerContextMenu();
  startBackgroundWork().catch(console.error);
});

extensionApi.contextMenus.onClicked.addListener((info, tab) => {
  if (MENU_IDS.includes(info.menuItemId)) {
    handleMenuClick(info, tab).catch(console.error);
  }
});

extensionApi.tabs.onCreated.addListener((tab) => {
  muteWorkerTabIfNeeded(tab.id, tab.url || tab.pendingUrl).catch(console.error);
});

extensionApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  muteWorkerTabIfNeeded(tabId, changeInfo.url || (tab && tab.url)).catch(console.error);
});

extensionApi.runtime.onMessage.addListener((message, sender) => {
  return handleRuntimeMessage(message, sender);
});

registerContextMenu();
startBackgroundWork().catch(console.error);
