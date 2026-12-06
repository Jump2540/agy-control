package com.agycontrol.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.view.HapticFeedbackConstants;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebViewAssetLoader;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends AppCompatActivity {

    private static final String APP_INDEX_URL =
            "https://appassets.androidplatform.net/assets/www/index.html";

    private FrameLayout rootContainer;
    private WebView webView;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private volatile File pendingInstallApk = null;
    private volatile boolean waitingInstallPermission = false;
    private ConnectivityManager connectivityManager = null;
    private ConnectivityManager.NetworkCallback networkCallback = null;
    private volatile boolean lastNetworkAvailable = true;
    private volatile String lastNetworkTransport = "unknown";
    private volatile String pendingDeepLinkUri = null;
    private volatile String pendingNavTargetJson = null;
    private ValueCallback<Uri[]> filePathCallback = null;
    private ActivityResultLauncher<Intent> fileChooserLauncher = null;
    private ActivityResultLauncher<String> notificationPermissionLauncher = null;

    private static volatile MainActivity activeActivity = null;

    static void notifyProgressUnpinnedFromService(String cid) {
        MainActivity act = activeActivity;
        if (act == null || cid == null) return;
        act.runOnUiThread(() -> {
            if (act.webView != null) {
                String safeJson = JSONObject.quote(cid);
                act.webView.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('agy:progress-unpinned',{detail:{conversationId:" + safeJson + "}}));",
                        null
                );
            }
        });
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        activeActivity = this;

        rootContainer = new FrameLayout(this);
        webView = new WebView(this);
        rootContainer.addView(
                webView,
                new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                )
        );
        setContentView(rootContainer);

        // Handle Android 15/16 edge-to-edge system bars and soft keyboard insets cleanly
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer, (view, windowInsets) -> {
            Insets insets = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.ime()
            );
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        applySystemBarsTheme(false);

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setAllowFileAccess(true);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        webView.setHapticFeedbackEnabled(true);

        webView.addJavascriptInterface(new AgyUpdaterBridge(), "AgyAndroid");
        AgyNotifier.ensureChannels(this);
        notificationPermissionLauncher = registerForActivityResult(
                new ActivityResultContracts.RequestPermission(),
                granted -> {
                    emitNotificationPermissionResult(Boolean.TRUE.equals(granted));
                    if (Boolean.TRUE.equals(granted)) {
                        AgyNotifier.syncMonitorService(MainActivity.this);
                    }
                }
        );
        fileChooserLauncher = registerForActivityResult(
                new ActivityResultContracts.StartActivityForResult(),
                result -> {
                    if (filePathCallback == null) return;
                    Uri[] uris = null;
                    if (result.getResultCode() == RESULT_OK && result.getData() != null) {
                        Intent data = result.getData();
                        if (data.getClipData() != null) {
                            int count = data.getClipData().getItemCount();
                            uris = new Uri[count];
                            for (int i = 0; i < count; i++) {
                                uris[i] = data.getClipData().getItemAt(i).getUri();
                            }
                        } else if (data.getData() != null) {
                            uris = new Uri[]{ data.getData() };
                        }
                    }
                    filePathCallback.onReceiveValue(uris);
                    filePathCallback = null;
                }
        );
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                    WebView view,
                    ValueCallback<Uri[]> callback,
                    FileChooserParams params
            ) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                try {
                    Intent chooser = params.createIntent();
                    fileChooserLauncher.launch(chooser);
                    return true;
                } catch (Exception err) {
                    filePathCallback = null;
                    return false;
                }
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(
                    WebView view,
                    WebResourceRequest request
            ) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(
                    WebView view,
                    WebResourceRequest request
            ) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                if ("agycontrol".equalsIgnoreCase(scheme)) {
                    handleDeepLinkUri(uri.toString());
                    return true;
                }
                String host = uri.getHost();
                if ("appassets.androidplatform.net".equalsIgnoreCase(host)) {
                    return false;
                }
                openExternalBrowser(uri.toString());
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (pendingDeepLinkUri != null) {
                    emitDeepLinkEvent(pendingDeepLinkUri);
                }
            }
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                webView.evaluateJavascript(
                        "(window.__agyHandleBack ? window.__agyHandleBack() : 'exit')",
                        result -> {
                            if ("\"exit\"".equals(result) || "null".equals(result)) {
                                if (webView.canGoBack()) {
                                    webView.goBack();
                                } else {
                                    setEnabled(false);
                                    getOnBackPressedDispatcher().onBackPressed();
                                }
                            }
                        }
                );
            }
        });

        captureDeepLinkFromIntent(getIntent());
        captureNotificationNavFromIntent(getIntent());
        registerNetworkMonitor();
        webView.loadUrl(APP_INDEX_URL);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureDeepLinkFromIntent(intent);
        captureNotificationNavFromIntent(intent);
    }

    private void captureNotificationNavFromIntent(Intent intent) {
        if (intent == null) return;
        String conv = intent.getStringExtra(AgyNotifier.EXTRA_NAV_CONV);
        String tab = intent.getStringExtra(AgyNotifier.EXTRA_NAV_TAB);
        if ((conv == null || conv.isEmpty()) && (tab == null || tab.isEmpty())) return;
        intent.removeExtra(AgyNotifier.EXTRA_NAV_CONV);
        intent.removeExtra(AgyNotifier.EXTRA_NAV_TAB);
        try {
            JSONObject obj = new JSONObject();
            if (conv != null && !conv.isEmpty()) obj.put("conversationId", conv);
            if (tab != null && !tab.isEmpty()) obj.put("tab", tab);
            String payload = obj.toString();
            pendingNavTargetJson = payload;
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('agy:navigate', { detail: " + payload + " }));",
                            null
                    );
                }
            });
        } catch (Exception ignored) {
        }
    }

    private void emitNotificationPermissionResult(boolean granted) {
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('agy:android-notif-permission', { detail: { granted: " + granted + " } }));",
                        null
                );
            }
        });
    }

    private void captureDeepLinkFromIntent(Intent intent) {
        if (intent == null) return;
        Uri data = intent.getData();
        if (data != null && "agycontrol".equalsIgnoreCase(data.getScheme())) {
            handleDeepLinkUri(data.toString());
        }
    }

    private void handleDeepLinkUri(String uri) {
        if (uri == null || uri.isEmpty()) return;
        pendingDeepLinkUri = uri;
        emitDeepLinkEvent(uri);
    }

    private void emitDeepLinkEvent(String uri) {
        final String quoted = JSONObject.quote(uri);
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('agy:deep-link', { detail: { uri: " + quoted + " } }));",
                        null
                );
            }
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        AgyNotifier.appInForeground = true;
        if (waitingInstallPermission && pendingInstallApk != null) {
            waitingInstallPermission = false;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                    || getPackageManager().canRequestPackageInstalls()) {
                launchApkInstaller(pendingInstallApk);
            } else {
                emitUpdaterEvent("error", 0, "앱 설치 권한이 거부되어 업데이트를 진행할 수 없습니다.");
            }
        }
    }

    @Override
    protected void onPause() {
        AgyNotifier.appInForeground = false;
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (activeActivity == this) {
            activeActivity = null;
        }
        super.onDestroy();
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
            networkCallback = null;
        }
        executor.shutdownNow();
    }

    private String describeTransport(NetworkCapabilities caps) {
        if (caps == null) return "none";
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return "vpn";
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return "wifi";
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) return "cellular";
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return "ethernet";
        return "other";
    }

    private void emitNetworkEvent(boolean available, String transport) {
        lastNetworkAvailable = available;
        lastNetworkTransport = transport;
        try {
            JSONObject obj = new JSONObject();
            obj.put("available", available);
            obj.put("transport", transport);
            final String payload = obj.toString();
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('agy:network-change', { detail: " + payload + " }));",
                            null
                    );
                }
            });
        } catch (Exception ignored) {
        }
    }

    private void registerNetworkMonitor() {
        try {
            connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) return;
            Network current = connectivityManager.getActiveNetwork();
            if (current != null) {
                NetworkCapabilities curCaps = connectivityManager.getNetworkCapabilities(current);
                lastNetworkAvailable = curCaps != null;
                lastNetworkTransport = describeTransport(curCaps);
            } else {
                lastNetworkAvailable = false;
                lastNetworkTransport = "none";
            }

            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(@NonNull Network network) {
                    NetworkCapabilities caps = connectivityManager.getNetworkCapabilities(network);
                    emitNetworkEvent(true, describeTransport(caps));
                }

                @Override
                public void onCapabilitiesChanged(@NonNull Network network, @NonNull NetworkCapabilities caps) {
                    String nextTransport = describeTransport(caps);
                    if (!lastNetworkAvailable || !nextTransport.equals(lastNetworkTransport)) {
                        emitNetworkEvent(true, nextTransport);
                    }
                }

                @Override
                public void onLost(@NonNull Network network) {
                    Network active = connectivityManager.getActiveNetwork();
                    if (active == null) {
                        emitNetworkEvent(false, "none");
                    } else {
                        NetworkCapabilities caps = connectivityManager.getNetworkCapabilities(active);
                        emitNetworkEvent(caps != null, describeTransport(caps));
                    }
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception ignored) {
        }
    }

    private void applySystemBarsTheme(boolean isLight) {
        final int bgColor = isLight ? 0xFFF7F7F7 : 0xFF0A0A0A;
        if (rootContainer != null) {
            rootContainer.setBackgroundColor(bgColor);
        }
        getWindow().setStatusBarColor(bgColor);
        getWindow().setNavigationBarColor(bgColor);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(
                getWindow(),
                getWindow().getDecorView()
        );
        if (controller != null) {
            controller.setAppearanceLightStatusBars(isLight);
            controller.setAppearanceLightNavigationBars(isLight);
        }
    }

    private void openExternalBrowser(@NonNull String url) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception ignored) {
        }
    }

    private void emitUpdaterEvent(String phase, int progress, String message) {
        try {
            JSONObject obj = new JSONObject();
            obj.put("phase", phase);
            obj.put("progress", progress);
            obj.put("message", message);
            final String quoted = JSONObject.quote(obj.toString());
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.evaluateJavascript(
                            "window.__agyUpdaterEvent && window.__agyUpdaterEvent(" + quoted + ");",
                            null
                    );
                }
            });
        } catch (Exception ignored) {
        }
    }

    private void launchApkInstaller(@NonNull File apkFile) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    && !getPackageManager().canRequestPackageInstalls()) {
                pendingInstallApk = apkFile;
                waitingInstallPermission = true;
                emitUpdaterEvent(
                        "permission_required",
                        100,
                        "설정에서 '출처를 알 수 없는 앱 설치'를 허용하면 자동으로 이어서 설치합니다."
                );
                Intent settingsIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())
                );
                settingsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(settingsIntent);
                return;
            }

            pendingInstallApk = null;
            emitUpdaterEvent("installing", 100, "Android 업데이트 설치 창을 실행합니다...");
            Uri contentUri = FileProvider.getUriForFile(
                    this,
                    getPackageName() + ".fileprovider",
                    apkFile
            );
            Intent installIntent = new Intent(Intent.ACTION_VIEW);
            installIntent.setDataAndType(contentUri, "application/vnd.android.package-archive");
            installIntent.addFlags(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK
            );
            startActivity(installIntent);
        } catch (Exception err) {
            emitUpdaterEvent("error", 0, "설치 실행 실패: " + err.getMessage());
        }
    }

    public class AgyUpdaterBridge {

        @JavascriptInterface
        public String getAppInfo() {
            try {
                JSONObject info = new JSONObject();
                info.put("isNativeAndroid", true);
                info.put("packageName", getPackageName());
                info.put("versionName", BuildConfig.VERSION_NAME);
                info.put("versionCode", BuildConfig.VERSION_CODE);
                info.put("githubRepo", BuildConfig.GITHUB_REPO);
                info.put("sdkInt", Build.VERSION.SDK_INT);
                boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                        || getPackageManager().canRequestPackageInstalls();
                info.put("canRequestPackageInstalls", canInstall);
                return info.toString();
            } catch (Exception err) {
                return "{\"isNativeAndroid\":true}";
            }
        }

        @JavascriptInterface
        public void checkForUpdate(String repo) {
            // Version checks use fetch() directly in JS, exposed cleanly if native polling is needed
            emitUpdaterEvent("checking", 0, "GitHub 릴리즈 확인 준비 완료: " + repo);
        }

        @JavascriptInterface
        public void openExternalUrl(String url) {
            if (url != null && (url.startsWith("https://") || url.startsWith("http://"))) {
                openExternalBrowser(url);
            }
        }

        @JavascriptInterface
        public String saveMediaBase64(String base64Data, String fileName, String mimeType) {
            try {
                if (base64Data == null || base64Data.isEmpty()) {
                    return "{\"ok\":false,\"error\":\"Empty media payload\"}";
                }
                byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                String safeName = (fileName == null || fileName.trim().isEmpty())
                        ? "agy-image-" + System.currentTimeMillis() + ".png"
                        : fileName.replaceAll("[\\\\/:*?\"<>|]", "_");
                String safeMime = (mimeType == null || mimeType.trim().isEmpty())
                        ? "image/png"
                        : mimeType.split(";")[0].trim();

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/AGYControl");
                    Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) {
                        return "{\"ok\":false,\"error\":\"Failed to allocate MediaStore download URI\"}";
                    }
                    try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                        if (out == null) {
                            return "{\"ok\":false,\"error\":\"Failed to open output stream\"}";
                        }
                        out.write(bytes);
                    }
                } else {
                    File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null) dir = getCacheDir();
                    File outDir = new File(dir, "AGYControl");
                    if (!outDir.exists()) outDir.mkdirs();
                    File outFile = new File(outDir, safeName);
                    try (FileOutputStream out = new FileOutputStream(outFile)) {
                        out.write(bytes);
                    }
                }

                JSONObject res = new JSONObject();
                res.put("ok", true);
                res.put("fileName", safeName);
                return res.toString();
            } catch (Exception err) {
                try {
                    JSONObject errObj = new JSONObject();
                    errObj.put("ok", false);
                    errObj.put("error", err.getMessage() != null ? err.getMessage() : err.toString());
                    return errObj.toString();
                } catch (Exception ignored) {
                    return "{\"ok\":false,\"error\":\"Save failed\"}";
                }
            }
        }

        @JavascriptInterface
        public void setSystemBarTheme(boolean isLight) {
            runOnUiThread(() -> applySystemBarsTheme(isLight));
        }

        @JavascriptInterface
        public void haptic(String kind) {
            final int feedbackType;
            if ("error".equals(kind)) {
                feedbackType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                        ? HapticFeedbackConstants.REJECT
                        : HapticFeedbackConstants.LONG_PRESS;
            } else if ("success".equals(kind)) {
                feedbackType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                        ? HapticFeedbackConstants.CONFIRM
                        : HapticFeedbackConstants.KEYBOARD_TAP;
            } else if ("medium".equals(kind)) {
                feedbackType = HapticFeedbackConstants.VIRTUAL_KEY;
            } else {
                feedbackType = HapticFeedbackConstants.KEYBOARD_TAP;
            }
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.performHapticFeedback(feedbackType);
                }
            });
        }

        @JavascriptInterface
        public String consumePendingDeepLink() {
            String uri = pendingDeepLinkUri;
            pendingDeepLinkUri = null;
            return uri != null ? uri : "";
        }

        @JavascriptInterface
        public String consumePendingNavTarget() {
            String payload = pendingNavTargetJson;
            pendingNavTargetJson = null;
            return payload != null ? payload : "";
        }

        @JavascriptInterface
        public String getNotificationStatus() {
            try {
                SharedPreferences p = AgyNotifier.prefs(MainActivity.this);
                boolean granted = AgyNotifier.hasPermission(MainActivity.this);
                JSONObject res = new JSONObject();
                res.put("supported", true);
                res.put("granted", granted);
                res.put("sdkInt", Build.VERSION.SDK_INT);
                res.put("enabled", p.getBoolean(AgyNotifier.KEY_ENABLED, true));
                res.put("backgroundServiceEnabled", p.getBoolean(AgyNotifier.KEY_BG_SERVICE, true));
                res.put("taskCompleted", p.getBoolean(AgyNotifier.KEY_TASK_COMPLETED, true));
                res.put("queueUpdates", p.getBoolean(AgyNotifier.KEY_QUEUE_UPDATES, true));
                res.put("accountAlerts", p.getBoolean(AgyNotifier.KEY_ACCOUNT_ALERTS, true));
                res.put("systemAlerts", p.getBoolean(AgyNotifier.KEY_SYSTEM_ALERTS, true));
                res.put("sound", p.getBoolean(AgyNotifier.KEY_SOUND, true));
                res.put("vibrate", p.getBoolean(AgyNotifier.KEY_VIBRATE, true));
                return res.toString();
            } catch (Exception err) {
                return "{\"supported\":true,\"granted\":false}";
            }
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS)
                        == PackageManager.PERMISSION_GRANTED) {
                    emitNotificationPermissionResult(true);
                    AgyNotifier.syncMonitorService(MainActivity.this);
                } else if (notificationPermissionLauncher != null) {
                    runOnUiThread(() -> notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS));
                }
            } else {
                emitNotificationPermissionResult(true);
                AgyNotifier.syncMonitorService(MainActivity.this);
            }
        }

        @JavascriptInterface
        public void openNotificationSettings() {
            try {
                Intent settingsIntent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(settingsIntent);
            } catch (Exception ignored) {
            }
        }

        @JavascriptInterface
        public void configureNotifications(String configJson) {
            if (configJson == null || configJson.isEmpty()) return;
            AgyNotifier.updateConfigAndSyncService(MainActivity.this, configJson);
        }

        @JavascriptInterface
        public void notify(
                String title,
                String body,
                String kind,
                String conversationId,
                String tab,
                String dedupeKey
        ) {
            AgyNotifier.showNotification(
                    MainActivity.this,
                    kind != null ? kind : "task",
                    title != null ? title : "AGY Control",
                    body != null ? body : "",
                    conversationId,
                    tab,
                    dedupeKey
            );
        }

        @JavascriptInterface
        public void pinProgressNotification(String jsonStr) {
            if (jsonStr == null || jsonStr.isEmpty()) return;
            try {
                AgyNotifier.pinAndShowLiveProgress(MainActivity.this, new JSONObject(jsonStr));
            } catch (Exception ignored) {
            }
        }

        @JavascriptInterface
        public void updateProgressNotification(String jsonStr) {
            if (jsonStr == null || jsonStr.isEmpty()) return;
            try {
                AgyNotifier.updateLiveProgressIfPinned(MainActivity.this, new JSONObject(jsonStr));
            } catch (Exception ignored) {
            }
        }

        @JavascriptInterface
        public void unpinProgressNotification(String conversationId) {
            if (conversationId == null || conversationId.trim().isEmpty()) return;
            AgyNotifier.cancelLiveProgressNotification(MainActivity.this, conversationId.trim());
        }

        @JavascriptInterface
        public String getPinnedProgressIds() {
            return AgyNotifier.getPinnedProgressIdsJson(MainActivity.this);
        }

        @JavascriptInterface
        public String getNetworkState() {
            try {
                JSONObject obj = new JSONObject();
                obj.put("available", lastNetworkAvailable);
                obj.put("transport", lastNetworkTransport);
                return obj.toString();
            } catch (Exception err) {
                return "{\"available\":true,\"transport\":\"unknown\"}";
            }
        }

        @JavascriptInterface
        public void openInstallPermissionSettings() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent settingsIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())
                );
                settingsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(settingsIntent);
            }
        }

        @JavascriptInterface
        public void downloadAndInstallUpdate(String apkUrl, String version) {
            if (apkUrl == null || (!apkUrl.startsWith("https://") && !apkUrl.startsWith("http://"))) {
                emitUpdaterEvent("error", 0, "잘못된 APK 다운로드 URL입니다.");
                return;
            }

            final String safeVersion = (version == null ? "latest" : version)
                    .replaceAll("[^a-zA-Z0-9._-]", "_");

            executor.execute(() -> {
                HttpURLConnection conn = null;
                try {
                    emitUpdaterEvent("downloading", 0, "GitHub에서 v" + safeVersion + " APK 다운로드 시작...");

                    String currentUrl = apkUrl;
                    for (int redirects = 0; redirects < 6; redirects++) {
                        conn = (HttpURLConnection) new URL(currentUrl).openConnection();
                        conn.setInstanceFollowRedirects(false);
                        conn.setConnectTimeout(15000);
                        conn.setReadTimeout(30000);
                        conn.setRequestProperty("User-Agent", "AGY-Control-Android/" + BuildConfig.VERSION_NAME);
                        int status = conn.getResponseCode();
                        if (status == HttpURLConnection.HTTP_MOVED_TEMP
                                || status == HttpURLConnection.HTTP_MOVED_PERM
                                || status == 303
                                || status == 307
                                || status == 308) {
                            String location = conn.getHeaderField("Location");
                            conn.disconnect();
                            if (location == null || location.isEmpty()) {
                                throw new IllegalStateException("Redirect location missing");
                            }
                            currentUrl = new URL(new URL(currentUrl), location).toString();
                            continue;
                        }
                        break;
                    }

                    if (conn == null || conn.getResponseCode() < 200 || conn.getResponseCode() >= 300) {
                        int code = conn == null ? -1 : conn.getResponseCode();
                        throw new IllegalStateException("APK 다운로드 HTTP 오류 (" + code + ")");
                    }

                    File baseDir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    File updatesDir = baseDir != null
                            ? new File(baseDir, "updates")
                            : new File(getCacheDir(), "updates");
                    if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                        throw new IllegalStateException("업데이트 저장 디렉터리를 생성할 수 없습니다.");
                    }

                    File apkFile = new File(updatesDir, "AGY-Control-v" + safeVersion + ".apk");
                    File tmpFile = new File(updatesDir, "AGY-Control-v" + safeVersion + ".apk.part");

                    long total = conn.getContentLengthLong();
                    long downloaded = 0;
                    int lastReported = -1;

                    try (InputStream in = conn.getInputStream();
                         FileOutputStream out = new FileOutputStream(tmpFile)) {
                        byte[] buf = new byte[16384];
                        int read;
                        while ((read = in.read(buf)) != -1) {
                            out.write(buf, 0, read);
                            downloaded += read;
                            if (total > 0) {
                                int pct = (int) Math.min(99, (downloaded * 100L) / total);
                                if (pct != lastReported && (pct % 5 == 0 || pct >= 95)) {
                                    lastReported = pct;
                                    emitUpdaterEvent(
                                            "downloading",
                                            pct,
                                            "업데이트 다운로드 중... " + pct + "%"
                                    );
                                }
                            }
                        }
                    }

                    // Validate APK ZIP magic header ('P', 'K')
                    byte[] magic = new byte[2];
                    try (FileInputStream fis = new FileInputStream(tmpFile)) {
                        if (fis.read(magic) < 2 || magic[0] != 0x50 || magic[1] != 0x4B) {
                            tmpFile.delete();
                            throw new IllegalStateException("다운로드된 파일이 올바른 APK가 아닙니다.");
                        }
                    }

                    if (apkFile.exists()) {
                        apkFile.delete();
                    }
                    if (!tmpFile.renameTo(apkFile)) {
                        throw new IllegalStateException("임시 APK 파일 이름 변경 실패");
                    }

                    emitUpdaterEvent("ready", 100, "다운로드 완료");
                    runOnUiThread(() -> launchApkInstaller(apkFile));
                } catch (Exception err) {
                    emitUpdaterEvent(
                            "error",
                            0,
                            "업데이트 실패: " + (err.getMessage() != null ? err.getMessage() : err.toString())
                    );
                } finally {
                    if (conn != null) conn.disconnect();
                }
            });
        }
    }

    private boolean wasStopped = false;

    @Override
    protected void onStart() {
        super.onStart();
        if (webView != null) {
            webView.onResume();
            webView.resumeTimers();
            if (wasStopped) {
                wasStopped = false;
                webView.post(() -> {
                    if (webView != null) {
                        webView.evaluateJavascript(
                                "window.dispatchEvent(new CustomEvent('agy:app-resume'));",
                                null
                        );
                    }
                });
            }
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        wasStopped = true;
    }
}
