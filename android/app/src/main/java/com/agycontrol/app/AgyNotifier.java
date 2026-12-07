package com.agycontrol.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Shared notification channel setup, preference store, deep-link PendingIntent builder,
 * live ongoing progress notification manager, and semantic SSE event formatter for both
 * MainActivity and AgyEventMonitorService.
 */
final class AgyNotifier {

    static final String PREFS_NAME = "agy_notif_store";
    static final String KEY_BASE_URL = "base_url";
    static final String KEY_TOKEN = "token";
    static final String KEY_ENABLED = "enabled";
    static final String KEY_BG_SERVICE = "bg_service";
    static final String KEY_TASK_COMPLETED = "task_completed";
    static final String KEY_QUEUE_UPDATES = "queue_updates";
    static final String KEY_ACCOUNT_ALERTS = "account_alerts";
    static final String KEY_SYSTEM_ALERTS = "system_alerts";
    static final String KEY_SOUND = "sound";
    static final String KEY_VIBRATE = "vibrate";
    static final String KEY_LAST_EVENT_ID = "last_event_id";
    static final String KEY_PINNED_PROGRESS_IDS = "pinned_progress_ids";

    static final String CH_TASKS = "agy_tasks_v1";
    static final String CH_TASKS_SILENT = "agy_tasks_silent_v1";
    static final String CH_ALERTS = "agy_alerts_v1";
    static final String CH_PROGRESS = "agy_live_progress_v1";
    static final String CH_MONITOR = "agy_bg_monitor_v1";

    static final String EXTRA_NAV_CONV = "agy_nav_conv";
    static final String EXTRA_NAV_TAB = "agy_nav_tab";
    static final String EXTRA_UNPIN_PROGRESS_CONV = "agy_unpin_progress_conv";
    static final String ACTION_UNPIN_PROGRESS = "com.agycontrol.app.ACTION_UNPIN_PROGRESS";
    static final String GROUP_NOTIFS = "com.agycontrol.app.NOTIFICATIONS";

    static final int MONITOR_NOTIFICATION_ID = 41001;
    static final int LIVE_PROGRESS_ID_BASE = 41500;

    static volatile boolean appInForeground = false;

    private AgyNotifier() {
    }

    static SharedPreferences prefs(@NonNull Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    static boolean hasPermission(@NonNull Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED;
        }
        return true;
    }

    static void ensureChannels(@NonNull Context ctx) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        NotificationChannel tasks = new NotificationChannel(
                CH_TASKS,
                "작업 완료 · 대기열 알림",
                NotificationManager.IMPORTANCE_HIGH
        );
        tasks.setDescription("에이전트 작업 완료 및 대기열 전송 알림");
        tasks.enableVibration(true);
        nm.createNotificationChannel(tasks);

        NotificationChannel tasksSilent = new NotificationChannel(
                CH_TASKS_SILENT,
                "무음 작업 알림",
                NotificationManager.IMPORTANCE_DEFAULT
        );
        tasksSilent.setDescription("소리·진동 없이 조용히 표시되는 작업 알림");
        tasksSilent.enableVibration(false);
        tasksSilent.setSound(null, null);
        nm.createNotificationChannel(tasksSilent);

        NotificationChannel alerts = new NotificationChannel(
                CH_ALERTS,
                "인증 · 할당량 · 오류 경고",
                NotificationManager.IMPORTANCE_HIGH
        );
        alerts.setDescription("계정 인증 만료, 할당량 부족, 전송 실패 경고");
        alerts.enableVibration(true);
        nm.createNotificationChannel(alerts);

        NotificationChannel progress = new NotificationChannel(
                CH_PROGRESS,
                "작업 진행상황 고정 알림",
                NotificationManager.IMPORTANCE_DEFAULT
        );
        progress.setDescription("길게 눌러 고정한 작업의 실시간 진행 단계를 알림창에 표시합니다");
        progress.setShowBadge(false);
        progress.enableVibration(false);
        progress.setSound(null, null);
        nm.createNotificationChannel(progress);
        nm.deleteNotificationChannel(CH_MONITOR);
    }

    static Notification buildMonitorServiceNotification(@NonNull Context ctx, @NonNull String statusText) {
        ensureChannels(ctx);
        Intent openIntent = new Intent(ctx, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(
                ctx,
                MONITOR_NOTIFICATION_ID,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        return new NotificationCompat.Builder(ctx, CH_MONITOR)
                .setSmallIcon(R.drawable.ic_stat_agy)
                .setColor(0xFF121212)
                .setContentTitle("AGY Control")
                .setContentText(statusText)
                .setOngoing(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setContentIntent(pi)
                .build();
    }

    static void showNotification(
            @NonNull Context ctx,
            @NonNull String kind,
            @NonNull String title,
            @NonNull String body,
            @Nullable String conversationId,
            @Nullable String tab,
            @Nullable String dedupeKey
    ) {
        if (!hasPermission(ctx)) return;
        SharedPreferences p = prefs(ctx);
        if (!p.getBoolean(KEY_ENABLED, true)) return;
        ensureChannels(ctx);

        boolean soundOn = p.getBoolean(KEY_SOUND, true);
        boolean vibrateOn = p.getBoolean(KEY_VIBRATE, true);

        final String channelId;
        if ("alert".equals(kind) || "error".equals(kind)) {
            channelId = (soundOn || vibrateOn) ? CH_ALERTS : CH_TASKS_SILENT;
        } else {
            channelId = (soundOn || vibrateOn) ? CH_TASKS : CH_TASKS_SILENT;
        }

        int notifId = (dedupeKey != null && !dedupeKey.isEmpty())
                ? 42000 + Math.abs(dedupeKey.hashCode() % 10000)
                : (int) (42000 + (System.currentTimeMillis() % 10000));

        Intent intent = new Intent(ctx, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (conversationId != null && !conversationId.trim().isEmpty()) {
            intent.putExtra(EXTRA_NAV_CONV, conversationId.trim());
        }
        if (tab != null && !tab.trim().isEmpty()) {
            intent.putExtra(EXTRA_NAV_TAB, tab.trim());
        }

        PendingIntent contentIntent = PendingIntent.getActivity(
                ctx,
                notifId,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        boolean isAlert = "alert".equals(kind) || "error".equals(kind);
        String subLabel = isAlert ? "경고" : ("task".equals(kind) ? "작업" : "시스템");
        boolean hasDeepLink = (conversationId != null && !conversationId.trim().isEmpty())
                || (tab != null && !tab.trim().isEmpty());

        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, channelId)
                .setSmallIcon(R.drawable.ic_stat_agy)
                .setColor(isAlert ? 0xFFD93025 : 0xFF0D0D0D)
                .setSubText("AGY · " + subLabel)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle()
                        .setBigContentTitle(title)
                        .setSummaryText("AGY Control · " + subLabel)
                        .bigText(body))
                .setGroup(GROUP_NOTIFS)
                .setShowWhen(true)
                .setAutoCancel(true)
                .setContentIntent(contentIntent)
                .setPriority(isAlert
                        ? NotificationCompat.PRIORITY_HIGH
                        : NotificationCompat.PRIORITY_DEFAULT)
                .setCategory(isAlert
                        ? NotificationCompat.CATEGORY_ERROR
                        : NotificationCompat.CATEGORY_STATUS);

        if (hasDeepLink) {
            builder.addAction(0, "바로 보기", contentIntent);
        }

        if (!soundOn && !vibrateOn) {
            builder.setSilent(true);
        }

        try {
            NotificationManagerCompat.from(ctx).notify(notifId, builder.build());
        } catch (SecurityException ignored) {
            // Permission may be revoked concurrently by the user
        }
    }

    static void updateConfigAndSyncService(@NonNull Context ctx, @NonNull String jsonStr) {
        try {
            JSONObject obj = new JSONObject(jsonStr);
            SharedPreferences.Editor ed = prefs(ctx).edit();
            if (obj.has("baseUrl")) ed.putString(KEY_BASE_URL, obj.optString("baseUrl", "").trim());
            if (obj.has("token")) ed.putString(KEY_TOKEN, obj.optString("token", "").trim());
            if (obj.has("enabled")) ed.putBoolean(KEY_ENABLED, obj.optBoolean("enabled", true));
            if (obj.has("backgroundServiceEnabled")) {
                ed.putBoolean(KEY_BG_SERVICE, obj.optBoolean("backgroundServiceEnabled", true));
            }
            if (obj.has("taskCompleted")) ed.putBoolean(KEY_TASK_COMPLETED, obj.optBoolean("taskCompleted", true));
            if (obj.has("queueUpdates")) ed.putBoolean(KEY_QUEUE_UPDATES, obj.optBoolean("queueUpdates", true));
            if (obj.has("accountAlerts")) ed.putBoolean(KEY_ACCOUNT_ALERTS, obj.optBoolean("accountAlerts", true));
            if (obj.has("systemAlerts")) ed.putBoolean(KEY_SYSTEM_ALERTS, obj.optBoolean("systemAlerts", true));
            if (obj.has("sound")) ed.putBoolean(KEY_SOUND, obj.optBoolean("sound", true));
            if (obj.has("vibrate")) ed.putBoolean(KEY_VIBRATE, obj.optBoolean("vibrate", true));
            ed.apply();
            syncMonitorService(ctx);
        } catch (Exception ignored) {
        }
    }

    static void syncMonitorService(@NonNull Context ctx) {
        // Do not run an ongoing foreground-service "실시간 작업 감시 중" notification.
        try {
            ctx.stopService(new Intent(ctx, AgyEventMonitorService.class));
        } catch (Exception ignored) {
        }
        try {
            NotificationManagerCompat.from(ctx).cancel(MONITOR_NOTIFICATION_ID);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationManager nm = ctx.getSystemService(NotificationManager.class);
                if (nm != null) nm.deleteNotificationChannel(CH_MONITOR);
            }
        } catch (Exception ignored) {
        }
    }

    static void formatAndNotifyEvent(@NonNull Context ctx, @NonNull JSONObject ev) {
        SharedPreferences p = prefs(ctx);
        if (!p.getBoolean(KEY_ENABLED, true) || !hasPermission(ctx)) return;

        String type = ev.optString("type", "");
        String summary = ev.optString("summary", "");
        JSONObject payload = ev.optJSONObject("payload");
        String cid = payload != null ? payload.optString("conversationId", "") : "";

        if ("conversation.completed".equals(type)) {
            if (!p.getBoolean(KEY_TASK_COMPLETED, true)) return;
            String titleText = payload != null ? payload.optString("title", "") : "";
            String preview = payload != null ? payload.optString("preview", "") : "";
            String body = !preview.isEmpty()
                    ? preview
                    : (!summary.isEmpty() ? summary : (!titleText.isEmpty() ? titleText : "대화가 응답을 완료했습니다."));
            showNotification(ctx, "task", "작업 완료", body, cid, "conversations", "done:" + cid);
            return;
        }

        if ("conversation.queue_updated".equals(type) && payload != null && payload.has("dispatchedOk")) {
            if (!p.getBoolean(KEY_QUEUE_UPDATES, true)) return;
            boolean ok = payload.optBoolean("dispatchedOk", true);
            String preview = payload.optString("dispatchedPreview", "");
            int remaining = payload.optInt("remainingCount", 0);
            if (!ok) {
                String err = payload.optString("dispatchedError", "전송 오류");
                showNotification(ctx, "alert", "대기열 메시지 전송 실패", err, cid, "conversations", "qerr:" + cid);
            } else {
                String body = !preview.isEmpty()
                        ? preview + (remaining > 0 ? " (남은 대기열 " + remaining + "건)" : "")
                        : summary;
                showNotification(ctx, "task", "대기열 메시지 전송", body, cid, "conversations", "qok:" + cid);
            }
            return;
        }

        if ("batch.dispatched".equals(type)) {
            if (!p.getBoolean(KEY_QUEUE_UPDATES, true)) return;
            showNotification(ctx, "task", "일괄 전송 완료", summary.isEmpty() ? "프롬프트 일괄 전송이 완료되었습니다." : summary, "", "conversations", "batch:" + ev.optString("id", ""));
            return;
        }

        if ("account.user_action_required".equals(type)
                || ("account.auth_state".equals(type) && payload != null && payload.optBoolean("expiredDetected", false))) {
            if (!p.getBoolean(KEY_ACCOUNT_ALERTS, true)) return;
            String body = summary.isEmpty() ? "계정 인증 확인이 필요합니다." : summary;
            showNotification(ctx, "alert", "계정 인증 필요", body, "", "accounts", "auth-alert");
            return;
        }

        if ("worker.reauth_required".equals(type)) {
            if (!p.getBoolean(KEY_SYSTEM_ALERTS, true)) return;
            showNotification(ctx, "alert", "워커 재인증 필요", summary.isEmpty() ? "워커 세션을 다시 로그인해야 합니다." : summary, "", "accounts", "worker-reauth");
            return;
        }

        if ("account.quota_updated".equals(type) && payload != null && payload.optBoolean("lowQuotaWarning", false)) {
            if (!p.getBoolean(KEY_ACCOUNT_ALERTS, true)) return;
            showNotification(ctx, "alert", "할당량 부족 경고", summary.isEmpty() ? "활성 계정의 잔여 할당량이 부족합니다." : summary, "", "usage", "quota-low");
        }
    }

    static int progressNotifId(@NonNull String conversationId) {
        return LIVE_PROGRESS_ID_BASE + Math.abs(conversationId.hashCode() % 400);
    }

    static List<String> getPinnedProgressIds(@NonNull Context ctx) {
        List<String> list = new ArrayList<>();
        String raw = prefs(ctx).getString(KEY_PINNED_PROGRESS_IDS, "[]");
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                String id = arr.optString(i, "").trim();
                if (!id.isEmpty() && !list.contains(id)) {
                    list.add(id);
                }
            }
        } catch (Exception ignored) {
        }
        return list;
    }

    static String getPinnedProgressIdsJson(@NonNull Context ctx) {
        JSONArray arr = new JSONArray();
        for (String id : getPinnedProgressIds(ctx)) {
            arr.put(id);
        }
        return arr.toString();
    }

    private static void savePinnedProgressIds(@NonNull Context ctx, @NonNull List<String> ids) {
        JSONArray arr = new JSONArray();
        for (String id : ids) {
            if (id != null && !id.trim().isEmpty()) {
                arr.put(id.trim());
            }
        }
        prefs(ctx).edit().putString(KEY_PINNED_PROGRESS_IDS, arr.toString()).apply();
    }

    static void addPinnedProgressId(@NonNull Context ctx, @NonNull String conversationId) {
        String cid = conversationId.trim();
        if (cid.isEmpty()) return;
        List<String> ids = getPinnedProgressIds(ctx);
        if (!ids.contains(cid)) {
            ids.add(cid);
            savePinnedProgressIds(ctx, ids);
        }
    }

    static void removePinnedProgressId(@NonNull Context ctx, @NonNull String conversationId) {
        String cid = conversationId.trim();
        if (cid.isEmpty()) return;
        List<String> ids = getPinnedProgressIds(ctx);
        if (ids.remove(cid)) {
            savePinnedProgressIds(ctx, ids);
        }
    }

    static void pinAndShowLiveProgress(@NonNull Context ctx, @NonNull JSONObject obj) {
        String cid = obj.optString("conversationId", "").trim();
        if (cid.isEmpty()) return;
        addPinnedProgressId(ctx, cid);
        showLiveProgressFromJson(ctx, obj);
        syncMonitorService(ctx);
    }

    static void updateLiveProgressIfPinned(@NonNull Context ctx, @NonNull JSONObject obj) {
        String cid = obj.optString("conversationId", "").trim();
        if (cid.isEmpty()) return;
        if (!getPinnedProgressIds(ctx).contains(cid)) return;
        showLiveProgressFromJson(ctx, obj);
    }

    static void showLiveProgressFromJson(@NonNull Context ctx, @NonNull JSONObject obj) {
        String cid = obj.optString("conversationId", "").trim();
        if (cid.isEmpty() || !hasPermission(ctx)) return;
        ensureChannels(ctx);

        String title = obj.optString("title", "").trim();
        String focus = obj.optString("focus", "").trim();
        String activeStep = obj.optString("activeStepTitle", "").trim();
        int doneCount = Math.max(0, obj.optInt("doneCount", 0));
        int totalCount = Math.max(0, obj.optInt("totalCount", 0));
        int percent = Math.max(0, Math.min(100, obj.optInt("percent", 0)));
        boolean isRunning = obj.optBoolean("isRunning", false);
        boolean hasError = obj.optBoolean("hasError", false);
        String stepsSummary = obj.optString("stepsSummary", "").trim();

        String statusTag = hasError
                ? "오류"
                : isRunning
                    ? "진행 중"
                    : (totalCount > 0 && doneCount >= totalCount ? "완료" : "대기");
        String displayTitle = !title.isEmpty() ? title : (!focus.isEmpty() ? focus : "작업 진행상황");
        String notifTitle = totalCount > 0
                ? statusTag + " · " + displayTitle + " (" + doneCount + "/" + totalCount + " · " + percent + "%)"
                : statusTag + " · " + displayTitle;

        String singleLine = !activeStep.isEmpty()
                ? activeStep
                : (!focus.isEmpty() ? focus : (isRunning ? "작업을 처리하고 있습니다…" : "단계 확인"));
        String bigBody = !stepsSummary.isEmpty() ? stepsSummary : singleLine;

        int notifId = progressNotifId(cid);

        Intent openIntent = new Intent(ctx, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        openIntent.putExtra(EXTRA_NAV_CONV, cid);
        openIntent.putExtra(EXTRA_NAV_TAB, "conversations");
        PendingIntent contentIntent = PendingIntent.getActivity(
                ctx,
                notifId,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent unpinIntent = new Intent(ctx, AgyActionReceiver.class);
        unpinIntent.setAction(ACTION_UNPIN_PROGRESS);
        unpinIntent.putExtra(EXTRA_UNPIN_PROGRESS_CONV, cid);
        PendingIntent unpinPending = PendingIntent.getBroadcast(
                ctx,
                notifId + 1000,
                unpinIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        boolean indeterminate = isRunning && totalCount <= 0;
        String progressSub = totalCount > 0
                ? (statusTag + " · " + doneCount + "/" + totalCount + " (" + percent + "%)")
                : statusTag;
        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CH_PROGRESS)
                .setSmallIcon(R.drawable.ic_stat_agy)
                .setColor(hasError ? 0xFFB3261E : 0xFF0D0D0D)
                .setSubText(progressSub)
                .setContentTitle(displayTitle)
                .setContentText(singleLine)
                .setStyle(new NotificationCompat.BigTextStyle()
                        .setBigContentTitle(displayTitle)
                        .setSummaryText(progressSub)
                        .bigText(bigBody))
                .setProgress(100, percent, indeterminate)
                .setGroup(GROUP_NOTIFS + ".PROGRESS")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setShowWhen(true)
                .setCategory(NotificationCompat.CATEGORY_PROGRESS)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setContentIntent(contentIntent)
                .addAction(0, "대화 열기", contentIntent)
                .addAction(0, "알림 해제", unpinPending);

        try {
            NotificationManagerCompat.from(ctx).notify(notifId, builder.build());
        } catch (SecurityException ignored) {
        }
    }

    static void cancelLiveProgressNotification(@NonNull Context ctx, @NonNull String conversationId) {
        String cid = conversationId.trim();
        if (cid.isEmpty()) return;
        removePinnedProgressId(ctx, cid);
        try {
            NotificationManagerCompat.from(ctx).cancel(progressNotifId(cid));
        } catch (Exception ignored) {
        }
    }
}
