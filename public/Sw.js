// Service Worker for 혁리나목율♡ 가족 앱 (status-bar notifications & stopwatch background control)
let swTimerInterval = null;
let swTimerState = null;

function formatDurationSecKo(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}시간 ${m}분 ${rem}초`;
  if (m > 0) return `${m}분 ${rem}초`;
  return `${rem}초`;
}

function formatClock(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(s / 3600);
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const rem = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${m}:${rem}` : `${m}:${rem}`;
}

function stopSwTicker() {
  if (swTimerInterval) {
    clearInterval(swTimerInterval);
    swTimerInterval = null;
  }
  swTimerState = null;
}

async function closeStopwatchNotification() {
  try {
    const list = await self.registration.getNotifications({ tag: "app-stopwatch-running" });
    list.forEach((n) => {
      try { n.close(); } catch (e) {}
    });
  } catch (e) {}
}

async function pushSwStopwatchNotification() {
  if (!swTimerState || !swTimerState.running || swTimerState.mode !== "stopwatch") return;
  const nowMs = Date.now();
  const startedAtMs = Number(swTimerState.startedAtMs) || nowMs;
  const sec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const durKo = formatDurationSecKo(sec);
  const tStr = formatClock(sec);
  const labelTxt = swTimerState.label || "스톱워치";
  const extraSuffix = swTimerState.extraCnt > 0 ? ` 외 ${swTimerState.extraCnt}건` : "";

  try {
    await self.registration.showNotification(
      `⏱️ ${labelTxt} ${durKo} (${tStr})${extraSuffix}`,
      {
        body: `${durKo} 경과 중 · 아래 [끄기] 또는 탭하여 제어`,
        tag: "app-stopwatch-running",
        icon: "/app-icon-512.png",
        badge: "/app-icon-512.png",
        silent: true,
        requireInteraction: true,
        timestamp: startedAtMs,
        actions: [
          { action: "pause_stopwatch", title: "⏸ 일시정지" },
          { action: "stop_stopwatch", title: "⏹ 끄기" }
        ],
        data: {
          url: "/#tab=alarm",
          stopUrl: "/#tab=alarm&swAction=stop",
          pauseUrl: "/#tab=alarm&swAction=pause",
          tag: "app-stopwatch-running",
          kind: "stopwatch"
        }
      }
    );
  } catch (e) {}
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const msg = event?.data || {};
  if (msg.type === "STOP_STOPWATCH_NOTIF") {
    stopSwTicker();
    event.waitUntil(closeStopwatchNotification());
    return;
  }
  if (msg.type === "SYNC_STOPWATCH_NOTIF") {
    if (!msg.running || msg.mode !== "stopwatch") {
      stopSwTicker();
      return;
    }
    swTimerState = {
      running: true,
      mode: "stopwatch",
      startedAtMs: Number(msg.startedAtMs) || Date.now(),
      label: String(msg.label || "스톱워치"),
      extraCnt: Number(msg.extraCnt) || 0,
      syncedAtMs: Date.now()
    };
    if (!swTimerInterval) {
      swTimerInterval = setInterval(() => {
        if (!swTimerState || !swTimerState.running) {
          stopSwTicker();
          return;
        }
        // 백그라운드에서 클라이언트 응답 없이 무한 실행되는 것을 막기 위한 12시간 안전 상한
        if (Date.now() - swTimerState.syncedAtMs > 12 * 3600 * 1000) {
          stopSwTicker();
          return;
        }
        pushSwStopwatchNotification();
      }, 5000);
    }
  }
});

self.addEventListener("notificationclick", (event) => {
  const action = event.action || "";
  const data = event.notification?.data || {};
  event.notification.close();

  if (action === "stop_stopwatch" || action === "stop_timer" || action === "pause_stopwatch") {
    const isPause = action === "pause_stopwatch";
    const msgType = isPause ? "PAUSE_STOPWATCH" : "STOP_STOPWATCH";
    const fallbackUrl = isPause
      ? (data.pauseUrl || "/#tab=alarm&swAction=pause")
      : (data.stopUrl || "/#tab=alarm&swAction=stop");

    stopSwTicker();
    try {
      if (typeof BroadcastChannel !== "undefined") {
        const bc = new BroadcastChannel("family_stopwatch_ctrl");
        bc.postMessage({ type: msgType, action });
        bc.close();
      }
    } catch (e) {}

    event.waitUntil(
      Promise.all([
        closeStopwatchNotification(),
        self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
          if (clientList.length > 0) {
            clientList.forEach((client) => {
              try {
                client.postMessage({ type: msgType, action });
              } catch (e) {}
            });
            return undefined;
          }
          if (self.clients.openWindow) {
            return self.clients.openWindow(fallbackUrl);
          }
          return undefined;
        })
      ])
    );
    return;
  }

  const targetUrl = data.url || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ("focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});