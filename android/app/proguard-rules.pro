# Keep AgyUpdaterBridge JavaScript interface methods intact
-keepclassmembers class com.agycontrol.app.MainActivity$AgyUpdaterBridge {
    @android.webkit.JavascriptInterface <methods>;
}
