package com.campus.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.app.RemoteInput;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.text.ParseException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.ConcurrentHashMap;

/**
 * CAMPUS' native FCM notification builder:
 *  - Grouped NotificationCompat.MessagingStyle for chats (shows conversation stack cleanly)
 *  - Inline [Reply] via RemoteInput + [❤️ Like] on the specific message + [Mark read]
 *  - Monochrome small icon + brand accent (#6654f5) + high-priority heads-up channel
 *  - Unique PendingIntent requestCodes per action so buttons never collide
 */
public class CampusMessagingService extends MessagingService {

    public static final String KEY_REPLY_TEXT = "campus_reply_text";
    public static final String ACTION_LIKE_CHAT = "com.campus.app.ACTION_LIKE_CHAT";
    public static final String ACTION_MARK_READ = "com.campus.app.ACTION_MARK_READ";

    private static final String BRAND_COLOR = "#6654f5";
    private static final String CHANNEL_DEFAULT = "campus_default";
    private static final String CHANNEL_MESSAGES = "campus_messages";

    private static final class ChatLine {
        final String sender;
        final String text;
        final long when;
        ChatLine(String sender, String text, long when) {
            this.sender = sender;
            this.text = text;
            this.when = when;
        }
    }

    private static final ConcurrentHashMap<String, List<ChatLine>> CHAT_HISTORY = new ConcurrentHashMap<>();
    private static volatile boolean appVisible = false;

    public static void setAppVisible(boolean visible) {
        appVisible = visible;
    }

    public static void clearChatHistory(String chatId) {
        if (chatId != null && !chatId.isEmpty()) {
            CHAT_HISTORY.remove(chatId);
        }
    }

    @Override
    public void onMessageReceived(@NonNull RemoteMessage remoteMessage) {
        super.onMessageReceived(remoteMessage);
        Map<String, String> data = remoteMessage.getData();
        if (data.isEmpty() || appVisible) return;
        postNotification(data);
    }

    private void postNotification(Map<String, String> data) {
        NotificationManagerCompat manager = NotificationManagerCompat.from(this);
        if (!manager.areNotificationsEnabled()) return;
        ensureChannels();

        String category = orEmpty(data.get("category"));
        boolean isChat = "message".equals(category);
        String title = orEmpty(data.get("title"));
        if (title.isEmpty()) title = "CAMPUS";
        String body = orEmpty(data.get("body"));

        String tag = orEmpty(data.get("tag"));
        if (tag.isEmpty()) tag = "campus";
        String nid = orEmpty(data.get("nid"));
        int id = isChat && isUuid(data.get("entity_id"))
                ? ("chat:" + data.get("entity_id")).hashCode()
                : (nid.isEmpty() ? tag.hashCode() : nid.hashCode());
        long whenMs = parseWhen(data.get("created_at"));

        NotificationCompat.Builder builder = new NotificationCompat.Builder(
                this, isChat ? CHANNEL_MESSAGES : CHANNEL_DEFAULT)
                .setSmallIcon(R.drawable.ic_stat_campus)
                .setColor(Color.parseColor(BRAND_COLOR))
                .setContentTitle(title)
                .setContentText(body)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .setCategory(isChat
                        ? NotificationCompat.CATEGORY_MESSAGE
                        : NotificationCompat.CATEGORY_SOCIAL)
                .setWhen(whenMs);

        String chatId = data.get("entity_id");
        if (isChat && isUuid(chatId)) {
            String senderName = orEmpty(data.get("sender_name"));
            if (senderName.isEmpty()) senderName = title;
            List<ChatLine> lines = CHAT_HISTORY.computeIfAbsent(chatId, k -> new ArrayList<>());
            synchronized (lines) {
                lines.add(new ChatLine(senderName, body, whenMs));
                if (lines.size() > 6) {
                    lines.remove(0);
                }
                Person me = new Person.Builder().setName("You").build();
                NotificationCompat.MessagingStyle style = new NotificationCompat.MessagingStyle(me);
                for (ChatLine line : lines) {
                    Person sender = new Person.Builder().setName(line.sender).build();
                    style.addMessage(line.text, line.when, sender);
                }
                builder.setStyle(style);
            }
        } else {
            builder.setStyle(new NotificationCompat.BigTextStyle().bigText(body));
        }

        String link = orEmpty(data.get("link"));
        if (!link.isEmpty()) {
            String fullLink = link + (link.contains("?") ? "&" : "?")
                    + "nid=" + Uri.encode(nid) + "&tag=" + Uri.encode(tag);
            builder.setContentIntent(viewPendingIntent(fullLink, id * 31));
        } else {
            builder.setContentIntent(PendingIntent.getActivity(
                    this, id * 31, new Intent(this, MainActivity.class),
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        }

        String postId = data.get("post_id");
        String commentId = data.get("comment_id");
        String messageId = data.get("message_id");

        if ("comment".equals(category) && isUuid(postId) && isUuid(commentId)) {
            builder.addAction(0, "Like", viewPendingIntent(
                    "campus://post/" + postId + "?like=" + commentId + "&nid=" + Uri.encode(nid) + "&tag=" + Uri.encode(tag),
                    id * 31 + 1));
            builder.addAction(0, "Reply", viewPendingIntent(
                    "campus://post/" + postId + "?reply=" + commentId + "&nid=" + Uri.encode(nid) + "&tag=" + Uri.encode(tag),
                    id * 31 + 2));
        } else if (isChat && isUuid(chatId)) {
            // 1) Inline Reply
            Intent reply = new Intent(this, ReplyReceiver.class);
            reply.putExtra("chat", chatId);
            reply.putExtra("nid", nid);
            reply.putExtra("tag", tag);
            reply.putExtra("notif_id", id);
            PendingIntent replyPi = PendingIntent.getBroadcast(
                    this, id * 31 + 1, reply,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
            RemoteInput input = new RemoteInput.Builder(KEY_REPLY_TEXT)
                    .setLabel("Reply")
                    .build();
            builder.addAction(new NotificationCompat.Action.Builder(0, "Reply", replyPi)
                    .addRemoteInput(input)
                    .setAllowGeneratedReplies(false)
                    .build());

            // 2) Instagram-style Like reaction on this specific message
            if (isUuid(messageId)) {
                Intent likeIntent = new Intent(this, ReplyReceiver.class);
                likeIntent.setAction(ACTION_LIKE_CHAT);
                likeIntent.putExtra("chat", chatId);
                likeIntent.putExtra("message_id", messageId);
                likeIntent.putExtra("nid", nid);
                likeIntent.putExtra("tag", tag);
                likeIntent.putExtra("notif_id", id);
                PendingIntent likePi = PendingIntent.getBroadcast(
                        this, id * 31 + 2, likeIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                builder.addAction(0, "❤️ Like", likePi);
            }

            // 3) Mark Read
            Intent readIntent = new Intent(this, ReplyReceiver.class);
            readIntent.setAction(ACTION_MARK_READ);
            readIntent.putExtra("chat", chatId);
            readIntent.putExtra("nid", nid);
            readIntent.putExtra("tag", tag);
            readIntent.putExtra("notif_id", id);
            PendingIntent readPi = PendingIntent.getBroadcast(
                    this, id * 31 + 3, readIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            builder.addAction(0, "Mark read", readPi);
        }

        try {
            manager.notify(tag, id, builder.build());
        } catch (SecurityException ignored) {
        }
    }

    private PendingIntent viewPendingIntent(String uri, int requestCode) {
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(uri));
        intent.setPackage(getPackageName());
        return PendingIntent.getActivity(
                this, requestCode, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private void ensureChannels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        makeChannel(nm, CHANNEL_DEFAULT, "CAMPUS notifications",
                "Follows, likes, comments, mentions and campus activity");
        makeChannel(nm, CHANNEL_MESSAGES, "Messages",
                "Direct and community chat messages");
    }

    private void makeChannel(NotificationManager nm, String id, String name, String description) {
        NotificationChannel channel = new NotificationChannel(id, name, NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription(description);
        channel.enableVibration(true);
        nm.createNotificationChannel(channel);
    }

    private long parseWhen(String iso) {
        if (iso == null || iso.isEmpty()) return System.currentTimeMillis();
        try {
            SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
            format.setTimeZone(TimeZone.getTimeZone("UTC"));
            return format.parse(iso.substring(0, Math.min(iso.length(), 19))).getTime();
        } catch (ParseException | StringIndexOutOfBoundsException e) {
            return System.currentTimeMillis();
        }
    }

    private static boolean isUuid(String value) {
        return value != null && value.matches("(?i)[0-9a-f-]{32,36}");
    }

    private static String orEmpty(String value) {
        return value == null ? "" : value;
    }
}
