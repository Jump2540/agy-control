package com.agycontrol.app;

import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.annotation.Nullable;
import androidx.core.app.ServiceCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * Lightweight background SSE listener that watches Gateway events while AGY Control
 * is minimized or the screen is off, delivering instant native notifications and keeping
 * pinned live-progress notifications up to date.
 */
public class AgyEventMonitorService extends Service {

    private volatile boolean running = false;
    private volatile HttpURLConnection activeConn = null;
    private Thread workerThread = null;
    private Thread progressPollThread = null;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        SharedPreferences p = AgyNotifier.prefs(this);
        String baseUrl = p.getString(AgyNotifier.KEY_BASE_URL, "");
        String token = p.getString(AgyNotifier.KEY_TOKEN, "");
        boolean enabled = p.getBoolean(AgyNotifier.KEY_ENABLED, true)
                && p.getBoolean(AgyNotifier.KEY_BG_SERVICE, true);

        if (!enabled || baseUrl.isEmpty() || token.isEmpty() || !AgyNotifier.hasPermission(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }

        int fgsType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
                ? ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                : 0;
        ServiceCompat.startForeground(
                this,
                AgyNotifier.MONITOR_NOTIFICATION_ID,
                AgyNotifier.buildMonitorServiceNotification(this, "실시간 작업 완료·대기열 알림 감시 중"),
                fgsType
        );

        if (!running) {
            running = true;
            workerThread = new Thread(this::runSseLoop, "agy-bg-sse");
            workerThread.setDaemon(true);
            workerThread.start();
            progressPollThread = new Thread(this::runPinnedProgressLoop, "agy-bg-progress");
            progressPollThread.setDaemon(true);
            progressPollThread.start();
        }
        return START_STICKY;
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        stopSelf();
    }

    @Override
    public void onDestroy() {
        running = false;
        HttpURLConnection c = activeConn;
        activeConn = null;
        if (c != null) {
            try {
                c.disconnect();
            } catch (Exception ignored) {
            }
        }
        if (workerThread != null) {
            workerThread.interrupt();
            workerThread = null;
        }
        if (progressPollThread != null) {
            progressPollThread.interrupt();
            progressPollThread = null;
        }
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void runSseLoop() {
        int backoffMs = 2000;
        while (running) {
            SharedPreferences p = AgyNotifier.prefs(this);
            String baseUrl = p.getString(AgyNotifier.KEY_BASE_URL, "").replaceAll("/+$", "");
            String token = p.getString(AgyNotifier.KEY_TOKEN, "");
            boolean enabled = p.getBoolean(AgyNotifier.KEY_ENABLED, true)
                    && p.getBoolean(AgyNotifier.KEY_BG_SERVICE, true);

            if (!enabled || baseUrl.isEmpty() || token.isEmpty()) {
                stopSelf();
                return;
            }

            HttpURLConnection conn = null;
            try {
                String streamUrl = baseUrl + "/api/v1/events/stream";
                conn = (HttpURLConnection) new URL(streamUrl).openConnection();
                activeConn = conn;
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(75000);
                conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.setRequestProperty("Accept", "text/event-stream");
                conn.setRequestProperty("Cache-Control", "no-cache");
                String lastId = p.getString(AgyNotifier.KEY_LAST_EVENT_ID, "");
                if (!lastId.isEmpty()) {
                    conn.setRequestProperty("Last-Event-ID", lastId);
                }

                int code = conn.getResponseCode();
                if (code == 401 || code == 403) {
                    Thread.sleep(30000);
                    continue;
                }
                if (code < 200 || code >= 300) {
                    throw new IllegalStateException("SSE HTTP " + code);
                }

                backoffMs = 2000;
                try (BufferedReader reader = new BufferedReader(
                        new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8)
                )) {
                    String line;
                    String currentId = null;
                    StringBuilder dataBuf = new StringBuilder();

                    while (running && (line = reader.readLine()) != null) {
                        if (line.isEmpty()) {
                            if (dataBuf.length() > 0) {
                                String rawJson = dataBuf.toString().trim();
                                dataBuf.setLength(0);
                                handleSsePayload(rawJson, currentId);
                                currentId = null;
                            }
                            continue;
                        }
                        if (line.startsWith(":")) {
                            continue;
                        }
                        if (line.startsWith("id:")) {
                            currentId = line.substring(3).trim();
                        } else if (line.startsWith("data:")) {
                            if (dataBuf.length() > 0) dataBuf.append('\n');
                            dataBuf.append(line.substring(5).trim());
                        }
                    }
                }
            } catch (InterruptedException ie) {
                return;
            } catch (Exception ignored) {
            } finally {
                if (activeConn == conn) activeConn = null;
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored2) {
                    }
                }
            }

            if (!running) return;
            try {
                Thread.sleep(backoffMs);
            } catch (InterruptedException ie) {
                return;
            }
            backoffMs = Math.min(30000, backoffMs * 2);
        }
    }

    private void handleSsePayload(String rawJson, @Nullable String sseId) {
        if (rawJson.isEmpty()) return;
        try {
            JSONObject ev = new JSONObject(rawJson);
            String eventId = sseId != null && !sseId.isEmpty() ? sseId : ev.optString("id", "");
            if (!eventId.isEmpty()) {
                AgyNotifier.prefs(this).edit()
                        .putString(AgyNotifier.KEY_LAST_EVENT_ID, eventId)
                        .apply();
            }
            // Deliver native alerts when app is backgrounded or screen off;
            // foreground app dispatches context-aware notifications without duplicating.
            if (!AgyNotifier.appInForeground) {
                AgyNotifier.formatAndNotifyEvent(this, ev);
                String type = ev.optString("type", "");
                JSONObject payload = ev.optJSONObject("payload");
                String cid = payload != null ? payload.optString("conversationId", "").trim() : "";
                if (!cid.isEmpty()
                        && type.startsWith("conversation.")
                        && AgyNotifier.getPinnedProgressIds(this).contains(cid)) {
                    refreshSinglePinnedProgress(cid);
                }
            }
        } catch (Exception ignored) {
        }
    }

    private void runPinnedProgressLoop() {
        while (running) {
            try {
                Thread.sleep(5000);
            } catch (InterruptedException ie) {
                return;
            }
            if (!running) return;
            if (AgyNotifier.appInForeground) continue;
            List<String> pinned = AgyNotifier.getPinnedProgressIds(this);
            if (pinned.isEmpty()) continue;
            for (String cid : pinned) {
                if (!running || AgyNotifier.appInForeground) break;
                refreshSinglePinnedProgress(cid);
            }
        }
    }

    private void refreshSinglePinnedProgress(String cid) {
        SharedPreferences p = AgyNotifier.prefs(this);
        String baseUrl = p.getString(AgyNotifier.KEY_BASE_URL, "").replaceAll("/+$", "");
        String token = p.getString(AgyNotifier.KEY_TOKEN, "");
        if (baseUrl.isEmpty() || token.isEmpty() || !AgyNotifier.hasPermission(this)) return;

        HttpURLConnection conn = null;
        try {
            String urlStr = baseUrl + "/api/v1/conversations/"
                    + URLEncoder.encode(cid, "UTF-8") + "/transcript?limit=1";
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(8000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) return;

            StringBuilder sb = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8)
            )) {
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line);
                }
            }
            JSONObject root = new JSONObject(sb.toString());
            JSONObject tx = root.has("data") && root.optJSONObject("data") != null
                    ? root.optJSONObject("data")
                    : root;
            if (tx == null) return;

            JSONObject liveTask = tx.optJSONObject("liveTask");
            String runState = tx.optString("runState", "");
            boolean isRunning = "RUN_STATE_RUNNING".equals(runState);
            String title = tx.optString("title", "").trim();
            if (title.isEmpty()) title = tx.optString("summary", "").trim();

            String focus = liveTask != null ? liveTask.optString("focus", "").trim() : "";
            JSONArray steps = liveTask != null ? liveTask.optJSONArray("steps") : null;
            int totalCount = steps != null ? steps.length() : 0;
            int doneCount = 0;
            boolean hasError = false;
            String activeStep = "";
            StringBuilder summaryLines = new StringBuilder();

            if (steps != null) {
                for (int i = 0; i < totalCount; i++) {
                    JSONObject st = steps.optJSONObject(i);
                    if (st == null) continue;
                    String status = st.optString("status", "pending");
                    String stTitle = st.optString("title", "").trim();
                    if ("done".equals(status) || "skipped".equals(status)) {
                        doneCount++;
                    } else if ("failed".equals(status)) {
                        hasError = true;
                    } else if ("in_progress".equals(status) && activeStep.isEmpty()) {
                        activeStep = stTitle;
                    } else if ("pending".equals(status) && activeStep.isEmpty() && !isRunning) {
                        activeStep = stTitle;
                    }
                    if (summaryLines.length() > 0) summaryLines.append('\n');
                    String mark = "done".equals(status) ? "✓"
                            : "skipped".equals(status) ? "–"
                            : "failed".equals(status) ? "✕"
                            : "in_progress".equals(status) ? "▶" : "○";
                    summaryLines.append(mark).append(' ').append(stTitle);
                }
            }

            if (liveTask == null && !isRunning) {
                activeStep = "작업 완료";
            }
            int percent = totalCount > 0
                    ? Math.round((doneCount * 100f) / totalCount)
                    : (isRunning ? 36 : 100);

            JSONObject progressObj = new JSONObject();
            progressObj.put("conversationId", cid);
            progressObj.put("title", title);
            progressObj.put("focus", focus);
            progressObj.put("activeStepTitle", activeStep.isEmpty() ? focus : activeStep);
            progressObj.put("doneCount", doneCount);
            progressObj.put("totalCount", totalCount);
            progressObj.put("percent", percent);
            progressObj.put("isRunning", isRunning);
            progressObj.put("hasError", hasError);
            progressObj.put("stepsSummary", summaryLines.toString());

            AgyNotifier.updateLiveProgressIfPinned(this, progressObj);
        } catch (Exception ignored) {
        } finally {
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignored2) {
                }
            }
        }
    }
}
