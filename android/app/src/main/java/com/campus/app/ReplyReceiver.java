package com.campus.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.RemoteInput;

/**
 * Handles inline notification actions for Chats:
 *  - Inline Reply (RemoteInput)
 *  - ❤️ Like on the incoming message
 *  - Mark Read
 * Clears the stacked notification & delegates through the authenticated
 * campus:// deep link so all actions stay RLS-enforced under the user session.
 */
public class ReplyReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        NotificationManagerCompat manager = NotificationManagerCompat.from(context);
        String nid = intent.getStringExtra("nid");
        String tag = intent.getStringExtra("tag");
        String chat = intent.getStringExtra("chat");
        int notifId = intent.getIntExtra("notif_id", 0);

        String resolvedTag = (tag == null || tag.isEmpty()) ? "campus" : tag;
        int cancelId = notifId != 0
                ? notifId
                : (nid != null && !nid.isEmpty() ? nid.hashCode() : resolvedTag.hashCode());
        try {
            manager.cancel(resolvedTag, cancelId);
        } catch (SecurityException ignored) {
        }
        CampusMessagingService.clearChatHistory(chat);

        if (chat == null || !chat.matches("(?i)[0-9a-f-]{32,36}")) {
            return;
        }

        String action = intent.getAction();
        Uri.Builder builder = new Uri.Builder()
                .scheme("campus")
                .authority("chat")
                .appendPath(chat);

        if (CampusMessagingService.ACTION_LIKE_CHAT.equals(action)) {
            String messageId = intent.getStringExtra("message_id");
            if (messageId == null || !messageId.matches("(?i)[0-9a-f-]{32,36}")) return;
            builder.appendQueryParameter("like_msg", messageId);
        } else if (CampusMessagingService.ACTION_MARK_READ.equals(action)) {
            builder.appendQueryParameter("read", "1");
        } else {
            Bundle results = RemoteInput.getResultsFromIntent(intent);
            CharSequence text = results == null
                    ? null
                    : results.getCharSequence(CampusMessagingService.KEY_REPLY_TEXT);
            if (text == null || text.toString().trim().isEmpty()) {
                return;
            }
            builder.appendQueryParameter("send", text.toString());
        }

        Intent open = new Intent(Intent.ACTION_VIEW, builder.build());
        open.setPackage(context.getPackageName());
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(open);
        } catch (Exception ignored) {
        }
    }
}
