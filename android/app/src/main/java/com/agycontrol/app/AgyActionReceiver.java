package com.agycontrol.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Handles notification shade actions (e.g., unpinning live progress notifications)
 * synchronously without triggering background service restrictions.
 */
public class AgyActionReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        if (AgyNotifier.ACTION_UNPIN_PROGRESS.equals(intent.getAction())) {
            String cid = intent.getStringExtra(AgyNotifier.EXTRA_UNPIN_PROGRESS_CONV);
            if (cid != null && !cid.trim().isEmpty()) {
                AgyNotifier.cancelLiveProgressNotification(context, cid.trim());
                MainActivity.notifyProgressUnpinnedFromService(cid.trim());
            }
        }
    }
}
