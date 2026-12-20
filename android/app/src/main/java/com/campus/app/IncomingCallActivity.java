package com.campus.app;

import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.ValueAnimator;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.view.View;
import android.view.WindowManager;
import android.view.animation.AccelerateDecelerateInterpolator;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.TextView;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import java.lang.ref.WeakReference;

/**
 * Dedicated lightweight native lock-screen incoming call screen.
 * Decoupled from MainActivity's SplashScreen/WebView so Android wakes the
 * screen and displays caller identity + Accept/Decline instantaneously.
 */
public class IncomingCallActivity extends AppCompatActivity {

    private static final String TAG = "CampusCallUI";

    public static final String EXTRA_CALL_ID = "call_id";
    public static final String EXTRA_CALLER_NAME = "caller_name";
    public static final String EXTRA_GROUP_TITLE = "group_title";
    public static final String EXTRA_IS_GROUP = "is_group";
    public static final String EXTRA_CALL_TYPE = "call_type";

    private static volatile WeakReference<IncomingCallActivity> currentRef = new WeakReference<>(null);

    private String callId = "";
    private boolean isGroup = false;
    private boolean actionTaken = false;

    private TextView badgeText;
    private TextView callerNameView;
    private TextView subtitleView;
    private TextView initialsView;
    private ImageView avatarImageView;
    private ObjectAnimator outerPulseAnim;
    private ObjectAnimator innerPulseAnim;

    public static void updateCallerIfShowing(String targetCallId, String displayName, String subtitle, Bitmap avatar) {
        IncomingCallActivity act = currentRef.get();
        if (act == null || act.isFinishing() || act.isDestroyed()) return;
        if (targetCallId == null || !targetCallId.equals(act.callId)) return;
        act.runOnUiThread(() -> {
            if (act.isFinishing() || act.isDestroyed()) return;
            if (displayName != null && !displayName.trim().isEmpty()) {
                act.callerNameView.setText(displayName.trim());
                act.initialsView.setText(CampusCallRingManager.computeInitials(displayName.trim()));
            }
            if (subtitle != null && !subtitle.trim().isEmpty()) {
                act.subtitleView.setText(subtitle.trim());
            }
            if (avatar != null) {
                act.avatarImageView.setImageBitmap(avatar);
                act.avatarImageView.setVisibility(View.VISIBLE);
                act.initialsView.setVisibility(View.GONE);
            }
        });
    }

    public static void finishIfShowing(String targetCallId) {
        IncomingCallActivity act = currentRef.get();
        if (act == null || act.isFinishing() || act.isDestroyed()) return;
        if (targetCallId != null && !targetCallId.isEmpty() && !targetCallId.equals(act.callId)) {
            return;
        }
        act.runOnUiThread(() -> {
            if (!act.isFinishing() && !act.isDestroyed()) {
                act.finish();
            }
        });
    }

    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        applyLockScreenWindowFlags();
        super.onCreate(savedInstanceState);

        Intent intent = getIntent();
        callId = intent != null ? orEmpty(intent.getStringExtra(EXTRA_CALL_ID)) : "";
        if (callId.isEmpty() || !CampusCallRingManager.isCallStillRinging(callId)) {
            Log.i(TAG, "IncomingCallActivity skipped: call not ringing callId=" + callId);
            finish();
            return;
        }

        setContentView(R.layout.activity_incoming_call);
        currentRef = new WeakReference<>(this);

        badgeText = findViewById(R.id.call_badge_text);
        callerNameView = findViewById(R.id.call_caller_name);
        subtitleView = findViewById(R.id.call_subtitle);
        initialsView = findViewById(R.id.call_avatar_initials);
        avatarImageView = findViewById(R.id.call_avatar_image);
        ImageButton btnAccept = findViewById(R.id.btn_call_accept);
        ImageButton btnDecline = findViewById(R.id.btn_call_decline);

        bindFromIntent(intent);
        startPulseAnimations();

        // Populate immediately if CampusCallRingManager already cached avatar/name
        Bitmap cachedAvatar = CampusCallRingManager.getCachedAvatar(callId);
        if (cachedAvatar != null) {
            avatarImageView.setImageBitmap(cachedAvatar);
            avatarImageView.setVisibility(View.VISIBLE);
            initialsView.setVisibility(View.GONE);
        }

        btnAccept.setOnClickListener(v -> handleAccept());
        btnDecline.setOnClickListener(v -> handleDecline());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String nextCallId = intent != null ? orEmpty(intent.getStringExtra(EXTRA_CALL_ID)) : "";
        if (nextCallId.isEmpty() || !CampusCallRingManager.isCallStillRinging(nextCallId)) {
            finish();
            return;
        }
        callId = nextCallId;
        actionTaken = false;
        bindFromIntent(intent);
    }

    private void bindFromIntent(Intent intent) {
        String callerName = intent != null ? orEmpty(intent.getStringExtra(EXTRA_CALLER_NAME)) : "";
        String groupTitle = intent != null ? orEmpty(intent.getStringExtra(EXTRA_GROUP_TITLE)) : "";
        isGroup = intent != null && intent.getBooleanExtra(EXTRA_IS_GROUP, false);

        String displayTitle = CampusCallRingManager.resolveDisplayTitle(callerName, groupTitle, isGroup);
        String subtitle = CampusCallRingManager.resolveDisplaySubtitle(callerName, isGroup);

        badgeText.setText(isGroup ? "CAMPUS • Group video call" : "CAMPUS • Incoming video call");
        callerNameView.setText(displayTitle);
        subtitleView.setText(subtitle);
        initialsView.setText(CampusCallRingManager.computeInitials(displayTitle));
    }

    private void applyLockScreenWindowFlags() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            //noinspection deprecation
            getWindow().addFlags(
                    WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                            | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                            | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD);
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    private void handleAccept() {
        if (actionTaken || callId.isEmpty()) return;
        actionTaken = true;
        final Context appCtx = getApplicationContext();
        CampusCallRingManager.stopAll(appCtx, callId);
        // Persist BEFORE dismissing keyguard so unlock / process recreation never loses the accepted call
        CampusCallPlugin.persistPendingCallAction(appCtx, "accept", callId);
        CampusCallPlugin.dispatchOrQueueAction("accept", callId);

        final Runnable launchMain = () -> {
            Intent open = CampusCallRingManager.buildAcceptActivityIntent(appCtx, callId);
            open.addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
            try {
                startActivity(open);
            } catch (Exception e) {
                Log.w(TAG, "Unable to start MainActivity directly after accept: " + e.getMessage());
            }
            finish();
        };

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null && km.isKeyguardLocked()) {
                km.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
                    @Override
                    public void onDismissSucceeded() {
                        launchMain.run();
                    }

                    @Override
                    public void onDismissCancelled() {
                        // Still launch MainActivity over lock screen; ACTION_USER_PRESENT backs up unlock
                        launchMain.run();
                    }

                    @Override
                    public void onDismissError() {
                        launchMain.run();
                    }
                });
                return;
            }
        }
        launchMain.run();
    }

    private void handleDecline() {
        if (actionTaken || callId.isEmpty()) return;
        actionTaken = true;
        CampusCallRingManager.markCallTerminalAndStop(getApplicationContext(), callId);
        if (CampusCallPlugin.hasLiveWebView()) {
            CampusCallPlugin.dispatchOrQueueAction("decline", callId);
        } else {
            CampusCallActionReceiver.declineCallAsync(getApplicationContext(), callId);
        }
        finish();
    }

    private void startPulseAnimations() {
        View outer = findViewById(R.id.call_pulse_outer);
        View inner = findViewById(R.id.call_pulse_inner);
        if (outer != null) {
            outerPulseAnim = ObjectAnimator.ofPropertyValuesHolder(
                    outer,
                    PropertyValuesHolder.ofFloat(View.SCALE_X, 0.85f, 1.12f),
                    PropertyValuesHolder.ofFloat(View.SCALE_Y, 0.85f, 1.12f),
                    PropertyValuesHolder.ofFloat(View.ALPHA, 0.55f, 0.08f));
            outerPulseAnim.setDuration(1500);
            outerPulseAnim.setRepeatCount(ValueAnimator.INFINITE);
            outerPulseAnim.setRepeatMode(ValueAnimator.RESTART);
            outerPulseAnim.setInterpolator(new AccelerateDecelerateInterpolator());
            outerPulseAnim.start();
        }
        if (inner != null) {
            innerPulseAnim = ObjectAnimator.ofPropertyValuesHolder(
                    inner,
                    PropertyValuesHolder.ofFloat(View.SCALE_X, 0.9f, 1.08f),
                    PropertyValuesHolder.ofFloat(View.SCALE_Y, 0.9f, 1.08f),
                    PropertyValuesHolder.ofFloat(View.ALPHA, 0.7f, 0.2f));
            innerPulseAnim.setDuration(1500);
            innerPulseAnim.setStartDelay(300);
            innerPulseAnim.setRepeatCount(ValueAnimator.INFINITE);
            innerPulseAnim.setRepeatMode(ValueAnimator.RESTART);
            innerPulseAnim.setInterpolator(new AccelerateDecelerateInterpolator());
            innerPulseAnim.start();
        }
    }

    @Override
    protected void onDestroy() {
        if (outerPulseAnim != null) {
            outerPulseAnim.cancel();
            outerPulseAnim = null;
        }
        if (innerPulseAnim != null) {
            innerPulseAnim.cancel();
            innerPulseAnim = null;
        }
        IncomingCallActivity cur = currentRef.get();
        if (cur == this) {
            currentRef = new WeakReference<>(null);
        }
        super.onDestroy();
    }

    private static String orEmpty(String v) {
        return v == null ? "" : v.trim();
    }
}
