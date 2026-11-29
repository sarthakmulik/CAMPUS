package com.campus.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Outline;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.SurfaceTexture;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.MediaPlayer;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.text.TextUtils;
import android.util.Rational;
import android.util.TypedValue;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.camera.core.Camera;
import androidx.camera.core.CameraSelector;
import androidx.camera.core.FocusMeteringAction;
import androidx.camera.core.ImageCapture;
import androidx.camera.core.ImageCaptureException;
import androidx.camera.core.MeteringPoint;
import androidx.camera.core.Preview;
import androidx.camera.core.UseCaseGroup;
import androidx.camera.core.ViewPort;
import androidx.camera.core.ZoomState;
import androidx.camera.lifecycle.ProcessCameraProvider;
import androidx.camera.video.FallbackStrategy;
import androidx.camera.video.FileOutputOptions;
import androidx.camera.video.PendingRecording;
import androidx.camera.video.Quality;
import androidx.camera.video.QualitySelector;
import androidx.camera.video.Recorder;
import androidx.camera.video.Recording;
import androidx.camera.video.VideoCapture;
import androidx.camera.video.VideoRecordEvent;
import androidx.camera.view.PreviewView;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.exifinterface.media.ExifInterface;

import com.google.common.util.concurrent.ListenableFuture;

import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Instagram-grade native CameraX capture + review experience for Android:
 *  - Full-FOV native 1x hardware PreviewView with 9:16 WYSIWYG ViewPort
 *  - Tap shutter -> instant 9:16 upright JPEG
 *  - Hold shutter (>= 220ms) -> smooth hardware H.264/AAC MP4 recording
 *  - Slide finger up/down while holding shutter (or pinch / chips) -> smooth optical zoom
 *  - Hardware TextureView + MediaPlayer looping video review & Keep / 1x View-Once toggle
 */
public class CampusCameraActivity extends AppCompatActivity {

    public static final String EXTRA_MODE = "mode";
    public static final String EXTRA_INITIAL_MEDIA = "initialMedia";
    public static final String EXTRA_PEER_NAME = "peerName";
    public static final String RESULT_FILE_PATH = "filePath";
    public static final String RESULT_MIME = "mime";
    public static final String RESULT_NAME = "name";
    public static final String RESULT_SIZE = "size";
    public static final String RESULT_CAPTION = "caption";
    public static final String RESULT_VIEW_ONCE = "viewOnce";
    public static final String RESULT_ATTACH_ONLY = "attachOnly";
    public static final String RESULT_MEDIA_KIND = "mediaKind";

    private static final long HOLD_DELAY_MS = 220L;
    private static final long MAX_VIDEO_MS = 30_000L;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();

    private String mode = "chat";
    private String peerName = "Chat";
    private boolean handsFreeVideoMode = false;
    private int lensFacing = CameraSelector.LENS_FACING_BACK;
    private boolean torchOn = false;
    private float currentZoom = 1f;
    private float maxZoom = 4f;
    private boolean isRecording = false;
    private boolean isStoppingRecording = false;
    private volatile boolean isTakingPhoto = false;
    private boolean isPaused = false;
    private boolean mediaPrepared = false;
    private boolean deliveredResult = false;
    private boolean viewOnce = false;
    private boolean reviewMuted = false;

    private ProcessCameraProvider cameraProvider;
    private Camera camera;
    private ImageCapture imageCapture;
    private VideoCapture<Recorder> videoCapture;
    private Recording activeRecording;

    private File capturedFile;
    private String capturedMime;
    private String capturedName;
    private boolean isVideoCaptured = false;

    // Root views
    private FrameLayout rootLayout;
    private LinearLayout cameraContainer;
    private LinearLayout reviewContainer;
    private PreviewView previewView;
    private View focusRingView;
    private View flashOverlay;
    private TextView peerOrRecPill;
    private TextView zoomBadge;
    private TextView flashBtn;
    private TextView flipTopBtn;
    private TextView hintText;
    private LinearLayout zoomChipsRow;
    private final List<TextView> zoomChipViews = new ArrayList<>();
    private ShutterButtonView shutterView;
    private TextView flipBottomBtn;
    private LinearLayout captureModeRow;
    private TextView modePhotoBtn;
    private TextView modeVideoBtn;
    private ProgressBar busySpinner;

    // Review views
    private ImageView reviewImageView;
    private TextureView reviewTextureView;
    private MediaPlayer mediaPlayer;
    private Surface mediaSurface;
    private TextView sendToPill;
    private LinearLayout privacyRow;
    private TextView keepBtn;
    private TextView onceBtn;
    private TextView onceNoteView;
    private TextView muteBtn;
    private EditText captionInput;
    private TextView sendBtn;

    private long recStartMs = 0L;
    private final Runnable recTicker = new Runnable() {
        @Override
        public void run() {
            if (!isRecording) return;
            long elapsed = System.currentTimeMillis() - recStartMs;
            int secs = (int) Math.min(30, elapsed / 1000L);
            peerOrRecPill.setText(String.format(Locale.US, "● REC 00:%02d", secs));
            shutterView.setProgress(Math.min(1f, elapsed / (float) MAX_VIDEO_MS));
            if (elapsed >= MAX_VIDEO_MS) {
                stopVideoRecording();
                return;
            }
            mainHandler.postDelayed(this, 50L);
        }
    };

    private final ActivityResultLauncher<String[]> permissionLauncher =
        registerForActivityResult(new ActivityResultContracts.RequestMultiplePermissions(), grants -> {
            Boolean camGranted = grants.get(Manifest.permission.CAMERA);
            if (Boolean.TRUE.equals(camGranted) || hasPermission(Manifest.permission.CAMERA)) {
                previewView.post(this::initCameraProvider);
            } else {
                Toast.makeText(this, "Camera permission is required to capture photos & videos.", Toast.LENGTH_LONG).show();
                setResult(RESULT_CANCELED);
                finish();
            }
        });

    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(false);
            controller.setAppearanceLightNavigationBars(false);
        }
        getWindow().setStatusBarColor(Color.BLACK);
        getWindow().setNavigationBarColor(Color.BLACK);

        String extraMode = getIntent().getStringExtra(EXTRA_MODE);
        if ("post".equals(extraMode)) {
            mode = "post";
        }
        String initialMedia = getIntent().getStringExtra(EXTRA_INITIAL_MEDIA);
        if ("video".equals(initialMedia)) {
            handsFreeVideoMode = true;
        }
        String extraPeer = getIntent().getStringExtra(EXTRA_PEER_NAME);
        if (!TextUtils.isEmpty(extraPeer)) {
            peerName = extraPeer;
        }

        cleanOldCache();
        buildUi();
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (reviewContainer != null && reviewContainer.getVisibility() == View.VISIBLE) {
                    returnToCamera();
                    return;
                }
                if (isRecording) {
                    stopVideoRecording();
                    return;
                }
                setResult(RESULT_CANCELED);
                finish();
            }
        });
        requestCameraAndAudioIfNeeded();
    }

    private void cleanOldCache() {
        ioExecutor.execute(() -> {
            File dir = new File(getCacheDir(), "campus_cam");
            if (dir.exists()) {
                File[] files = dir.listFiles();
                if (files != null) {
                    long cutoff = System.currentTimeMillis() - 10 * 60_000L;
                    for (File f : files) {
                        if (f.lastModified() < cutoff) {
                            //noinspection ResultOfMethodCallIgnored
                            f.delete();
                        }
                    }
                }
            }
        });
    }

    private boolean hasPermission(String perm) {
        return ContextCompat.checkSelfPermission(this, perm) == PackageManager.PERMISSION_GRANTED;
    }

    private void requestCameraAndAudioIfNeeded() {
        List<String> needed = new ArrayList<>();
        if (!hasPermission(Manifest.permission.CAMERA)) needed.add(Manifest.permission.CAMERA);
        if (!hasPermission(Manifest.permission.RECORD_AUDIO)) needed.add(Manifest.permission.RECORD_AUDIO);
        if (needed.isEmpty()) {
            previewView.post(this::initCameraProvider);
        } else {
            permissionLauncher.launch(needed.toArray(new String[0]));
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private void buildUi() {
        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.parseColor("#07080D"));

        // 1. Live camera container ------------------------------------------------
        cameraContainer = new LinearLayout(this);
        cameraContainer.setOrientation(LinearLayout.VERTICAL);
        cameraContainer.setLayoutParams(new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        // Edge-to-edge full-width 9:16 viewfinder container centered horizontally.
        // Keeping stageW:stageH at exact 9:16 ensures CameraX FILL_CENTER matches the
        // captured 9:16 photo/video 1:1 with zero unwanted zoom on any screen size.
        FrameLayout stageWrapper = new FrameLayout(this);
        int screenW = getResources().getDisplayMetrics().widthPixels;
        int screenH = getResources().getDisplayMetrics().heightPixels;
        int maxStageH = Math.max(dp(320), screenH - dp(156));
        int stageW = Math.min(screenW - dp(8), Math.round(maxStageH * 9f / 16f));
        int stageH = Math.round(stageW * 16f / 9f);
        LinearLayout.LayoutParams stageLp = new LinearLayout.LayoutParams(
            stageW,
            stageH
        );
        stageLp.gravity = Gravity.CENTER_HORIZONTAL;
        stageLp.setMargins(dp(4), dp(4), dp(4), dp(6));
        stageWrapper.setLayoutParams(stageLp);
        stageWrapper.setClipToOutline(true);
        stageWrapper.setOutlineProvider(new ViewOutlineProvider() {
            @Override
            public void getOutline(View view, Outline outline) {
                outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), dp(24));
            }
        });
        stageWrapper.setBackgroundColor(Color.BLACK);

        previewView = new PreviewView(this);
        previewView.setImplementationMode(PreviewView.ImplementationMode.PERFORMANCE);
        // FILL_CENTER fills the stage exactly; stage is sized to screen-width × (width*16/9)
        // so the aspect ratio matches 9:16 exactly and there is no zoom or black bar.
        previewView.setScaleType(PreviewView.ScaleType.FILL_CENTER);
        previewView.setLayoutParams(new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        stageWrapper.addView(previewView);

        // Tap-to-focus ring
        focusRingView = new View(this);
        int ringSize = dp(64);
        focusRingView.setLayoutParams(new FrameLayout.LayoutParams(ringSize, ringSize));
        GradientDrawable focusBg = new GradientDrawable();
        focusBg.setShape(GradientDrawable.OVAL);
        focusBg.setStroke(dp(2), Color.WHITE);
        focusBg.setColor(Color.TRANSPARENT);
        focusRingView.setBackground(focusBg);
        focusRingView.setVisibility(View.GONE);
        stageWrapper.addView(focusRingView);

        // White shutter flash overlay
        flashOverlay = new View(this);
        flashOverlay.setLayoutParams(new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        flashOverlay.setBackgroundColor(Color.WHITE);
        flashOverlay.setAlpha(0f);
        flashOverlay.setVisibility(View.GONE);
        stageWrapper.addView(flashOverlay);

        // Top overlay inside viewfinder (Close, Message/REC pill, Flash, Flip)
        FrameLayout topBar = new FrameLayout(this);
        FrameLayout.LayoutParams topLp = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.TOP
        );
        topBar.setPadding(dp(14), dp(14), dp(14), dp(12));
        topBar.setLayoutParams(topLp);

        TextView closeBtn = makeCircleIcon("✕", 18, Color.parseColor("#66000000"), Color.WHITE);
        closeBtn.setOnClickListener(v -> {
            setResult(RESULT_CANCELED);
            finish();
        });
        topBar.addView(closeBtn, new FrameLayout.LayoutParams(dp(40), dp(40), Gravity.START | Gravity.CENTER_VERTICAL));

        peerOrRecPill = new TextView(this);
        peerOrRecPill.setText(getIdleHeaderText());
        peerOrRecPill.setTextColor(Color.WHITE);
        peerOrRecPill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        peerOrRecPill.setTypeface(Typeface.DEFAULT_BOLD);
        peerOrRecPill.setPadding(dp(14), dp(6), dp(14), dp(6));
        peerOrRecPill.setMaxWidth(dp(185));
        peerOrRecPill.setSingleLine(true);
        peerOrRecPill.setEllipsize(TextUtils.TruncateAt.END);
        peerOrRecPill.setBackground(makePillBg(Color.parseColor("#77000000"), 0));
        topBar.addView(peerOrRecPill, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.CENTER
        ));

        LinearLayout topRight = new LinearLayout(this);
        topRight.setOrientation(LinearLayout.HORIZONTAL);
        topRight.setGravity(Gravity.CENTER_VERTICAL);

        zoomBadge = new TextView(this);
        zoomBadge.setTextColor(Color.parseColor("#FFD166"));
        zoomBadge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        zoomBadge.setTypeface(Typeface.DEFAULT_BOLD);
        zoomBadge.setPadding(dp(10), dp(5), dp(10), dp(5));
        zoomBadge.setBackground(makePillBg(Color.parseColor("#88000000"), Color.parseColor("#44FFFFFF")));
        zoomBadge.setVisibility(View.GONE);
        LinearLayout.LayoutParams zbLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        zbLp.rightMargin = dp(8);
        topRight.addView(zoomBadge, zbLp);

        flashBtn = makeCircleIcon("⚡", 17, Color.parseColor("#66000000"), Color.WHITE);
        flashBtn.setOnClickListener(v -> toggleTorch());
        LinearLayout.LayoutParams fbLp = new LinearLayout.LayoutParams(dp(40), dp(40));
        fbLp.rightMargin = dp(8);
        topRight.addView(flashBtn, fbLp);

        flipTopBtn = makeCircleIcon("⇄", 18, Color.parseColor("#66000000"), Color.WHITE);
        flipTopBtn.setOnClickListener(v -> flipCamera());
        topRight.addView(flipTopBtn, new LinearLayout.LayoutParams(dp(40), dp(40)));

        topBar.addView(topRight, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.END | Gravity.CENTER_VERTICAL
        ));
        stageWrapper.addView(topBar);

        // Floating zoom chips (1x / 1.5x / 2x / 3x) inside bottom of viewfinder
        zoomChipsRow = new LinearLayout(this);
        zoomChipsRow.setOrientation(LinearLayout.HORIZONTAL);
        zoomChipsRow.setGravity(Gravity.CENTER);
        zoomChipsRow.setPadding(dp(6), dp(4), dp(6), dp(4));
        zoomChipsRow.setBackground(makePillBg(Color.parseColor("#78000000"), 0));
        float[] presets = new float[]{1f, 1.5f, 2f, 3f};
        for (float z : presets) {
            TextView chip = new TextView(this);
            chip.setText(z == 1.5f ? "1.5×" : String.format(Locale.US, "%.0f×", z));
            chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            chip.setTypeface(Typeface.DEFAULT_BOLD);
            chip.setGravity(Gravity.CENTER);
            chip.setPadding(dp(11), dp(4), dp(11), dp(4));
            chip.setTag(z);
            chip.setOnClickListener(v -> {
                v.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
                setZoomRatio((float) v.getTag());
            });
            zoomChipViews.add(chip);
            zoomChipsRow.addView(chip);
        }
        updateZoomChipStyles(1f);
        FrameLayout.LayoutParams chipsLp = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL
        );
        chipsLp.bottomMargin = dp(14);
        stageWrapper.addView(zoomChipsRow, chipsLp);

        // Attach Pinch + Double-tap + Tap-to-focus on PreviewView
        ScaleGestureDetector scaleDetector = new ScaleGestureDetector(this, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
            @Override
            public boolean onScale(@NonNull ScaleGestureDetector detector) {
                setZoomRatio(currentZoom * detector.getScaleFactor());
                return true;
            }
        });
        GestureDetector tapDetector = new GestureDetector(this, new GestureDetector.SimpleOnGestureListener() {
            @Override
            public boolean onSingleTapConfirmed(@NonNull MotionEvent e) {
                triggerFocusAt(e.getX(), e.getY());
                return true;
            }

            @Override
            public boolean onDoubleTap(@NonNull MotionEvent e) {
                flipCamera();
                return true;
            }
        });
        previewView.setOnTouchListener((v, event) -> {
            scaleDetector.onTouchEvent(event);
            tapDetector.onTouchEvent(event);
            return true;
        });

        cameraContainer.addView(stageWrapper);

        // Bottom camera dock (Shutter + Flip + Hint)
        LinearLayout bottomDock = new LinearLayout(this);
        bottomDock.setOrientation(LinearLayout.VERTICAL);
        bottomDock.setGravity(Gravity.CENTER_HORIZONTAL);
        bottomDock.setPadding(dp(16), dp(6), dp(16), dp(12));

        LinearLayout controlsRow = new LinearLayout(this);
        controlsRow.setOrientation(LinearLayout.HORIZONTAL);
        controlsRow.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams crLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        controlsRow.setLayoutParams(crLp);

        View leftSpacer = new View(this);
        leftSpacer.setLayoutParams(new LinearLayout.LayoutParams(dp(46), dp(46)));
        controlsRow.addView(leftSpacer);

        FrameLayout shutterSlot = new FrameLayout(this);
        LinearLayout.LayoutParams ssLp = new LinearLayout.LayoutParams(0, dp(88), 1f);
        shutterSlot.setLayoutParams(ssLp);

        shutterView = new ShutterButtonView(this);
        FrameLayout.LayoutParams svLp = new FrameLayout.LayoutParams(dp(84), dp(84), Gravity.CENTER);
        shutterSlot.addView(shutterView, svLp);
        controlsRow.addView(shutterSlot);

        flipBottomBtn = makeCircleIcon("⇄", 21, Color.parseColor("#24FFFFFF"), Color.WHITE);
        flipBottomBtn.setOnClickListener(v -> flipCamera());
        controlsRow.addView(flipBottomBtn, new LinearLayout.LayoutParams(dp(46), dp(46)));

        bottomDock.addView(controlsRow);

        if ("post".equals(mode)) {
            captureModeRow = new LinearLayout(this);
            captureModeRow.setOrientation(LinearLayout.HORIZONTAL);
            captureModeRow.setGravity(Gravity.CENTER);
            captureModeRow.setPadding(dp(4), dp(3), dp(4), dp(3));
            captureModeRow.setBackground(makePillBg(Color.parseColor("#18FFFFFF"), 0));

            modePhotoBtn = new TextView(this);
            modePhotoBtn.setText("Photo");
            modePhotoBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            modePhotoBtn.setTypeface(Typeface.DEFAULT_BOLD);
            modePhotoBtn.setPadding(dp(12), dp(4), dp(12), dp(4));
            modePhotoBtn.setOnClickListener(v -> {
                if (isRecording) return;
                handsFreeVideoMode = false;
                updateCaptureModeUi();
            });
            captureModeRow.addView(modePhotoBtn);

            modeVideoBtn = new TextView(this);
            modeVideoBtn.setText("Reel Video");
            modeVideoBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            modeVideoBtn.setTypeface(Typeface.DEFAULT_BOLD);
            modeVideoBtn.setPadding(dp(12), dp(4), dp(12), dp(4));
            modeVideoBtn.setOnClickListener(v -> {
                if (isRecording) return;
                handsFreeVideoMode = true;
                updateCaptureModeUi();
            });
            captureModeRow.addView(modeVideoBtn);

            LinearLayout.LayoutParams cmLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            );
            cmLp.topMargin = dp(2);
            bottomDock.addView(captureModeRow, cmLp);
        }

        hintText = new TextView(this);
        hintText.setText(getIdleHintText());
        hintText.setTextColor(Color.parseColor("#B8FFFFFF"));
        hintText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        hintText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams htLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        htLp.topMargin = dp(4);
        bottomDock.addView(hintText, htLp);

        if ("post".equals(mode)) {
            updateCaptureModeUi();
        }

        cameraContainer.addView(bottomDock);
        rootLayout.addView(cameraContainer);

        // 2. Review container -----------------------------------------------------
        reviewContainer = new LinearLayout(this);
        reviewContainer.setOrientation(LinearLayout.VERTICAL);
        reviewContainer.setVisibility(View.GONE);
        reviewContainer.setBackgroundColor(Color.parseColor("#07080D"));
        reviewContainer.setLayoutParams(new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        FrameLayout reviewMediaBox = new FrameLayout(this);
        LinearLayout.LayoutParams rmbLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f
        );
        rmbLp.setMargins(dp(4), dp(4), dp(4), dp(6));
        reviewMediaBox.setLayoutParams(rmbLp);
        reviewMediaBox.setClipToOutline(true);
        reviewMediaBox.setOutlineProvider(new ViewOutlineProvider() {
            @Override
            public void getOutline(View view, Outline outline) {
                outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), dp(24));
            }
        });
        reviewMediaBox.setBackgroundColor(Color.BLACK);

        reviewImageView = new ImageView(this);
        reviewImageView.setScaleType(ImageView.ScaleType.FIT_CENTER);
        reviewImageView.setLayoutParams(new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ));
        reviewMediaBox.addView(reviewImageView);

        reviewTextureView = new TextureView(this);
        reviewTextureView.setLayoutParams(new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ));
        reviewTextureView.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
            @Override
            public void onSurfaceTextureAvailable(@NonNull SurfaceTexture surface, int width, int height) {
                if (isVideoCaptured && capturedFile != null) {
                    startVideoPlayback(surface);
                }
            }
            @Override
            public void onSurfaceTextureSizeChanged(@NonNull SurfaceTexture surface, int width, int height) {}
            @Override
            public boolean onSurfaceTextureDestroyed(@NonNull SurfaceTexture surface) {
                releaseMediaPlayer();
                return true;
            }
            @Override
            public void onSurfaceTextureUpdated(@NonNull SurfaceTexture surface) {}
        });
        reviewMediaBox.addView(reviewTextureView);

        // Top overlay for Review (Retake X, Mute toggle for video)
        FrameLayout reviewTop = new FrameLayout(this);
        reviewTop.setPadding(dp(14), dp(14), dp(14), dp(12));
        TextView retakeBtn = makeCircleIcon("✕", 18, Color.parseColor("#77000000"), Color.WHITE);
        retakeBtn.setOnClickListener(v -> returnToCamera());
        reviewTop.addView(retakeBtn, new FrameLayout.LayoutParams(dp(40), dp(40), Gravity.START | Gravity.CENTER_VERTICAL));

        sendToPill = new TextView(this);
        sendToPill.setText("post".equals(mode) ? "Create Post / Reel" : "Send to " + peerName);
        sendToPill.setTextColor(Color.WHITE);
        sendToPill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        sendToPill.setTypeface(Typeface.DEFAULT_BOLD);
        sendToPill.setPadding(dp(14), dp(6), dp(14), dp(6));
        sendToPill.setBackground(makePillBg(Color.parseColor("#77000000"), 0));
        reviewTop.addView(sendToPill, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER
        ));

        muteBtn = makeCircleIcon("🔊", 16, Color.parseColor("#77000000"), Color.WHITE);
        muteBtn.setOnClickListener(v -> toggleReviewMute());
        reviewTop.addView(muteBtn, new FrameLayout.LayoutParams(dp(40), dp(40), Gravity.END | Gravity.CENTER_VERTICAL));

        reviewMediaBox.addView(reviewTop, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP
        ));
        reviewContainer.addView(reviewMediaBox);

        // Review footer: Privacy mode (chat only) + Caption + Send/Use
        LinearLayout reviewFooter = new LinearLayout(this);
        reviewFooter.setOrientation(LinearLayout.VERTICAL);
        reviewFooter.setPadding(dp(14), dp(6), dp(14), dp(14));

        privacyRow = new LinearLayout(this);
        privacyRow.setOrientation(LinearLayout.HORIZONTAL);
        privacyRow.setGravity(Gravity.CENTER);

        keepBtn = new TextView(this);
        keepBtn.setText("Keep in chat");
        keepBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        keepBtn.setTypeface(Typeface.DEFAULT_BOLD);
        keepBtn.setPadding(dp(14), dp(7), dp(14), dp(7));
        keepBtn.setOnClickListener(v -> {
            viewOnce = false;
            updatePrivacyUi();
        });
        LinearLayout.LayoutParams kpLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        kpLp.rightMargin = dp(8);
        privacyRow.addView(keepBtn, kpLp);

        onceBtn = new TextView(this);
        onceBtn.setText("1× View once");
        onceBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        onceBtn.setTypeface(Typeface.DEFAULT_BOLD);
        onceBtn.setPadding(dp(14), dp(7), dp(14), dp(7));
        onceBtn.setOnClickListener(v -> {
            viewOnce = true;
            v.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
            updatePrivacyUi();
        });
        privacyRow.addView(onceBtn);
        reviewFooter.addView(privacyRow);

        onceNoteView = new TextView(this);
        onceNoteView.setText("Screenshots, screen recording & forwarding are blocked.");
        onceNoteView.setTextColor(Color.parseColor("#CBD5E1"));
        onceNoteView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        onceNoteView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams onLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        onLp.topMargin = dp(5);
        reviewFooter.addView(onceNoteView, onLp);

        LinearLayout sendBar = new LinearLayout(this);
        sendBar.setOrientation(LinearLayout.HORIZONTAL);
        sendBar.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams sbLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        sbLp.topMargin = dp(8);
        sendBar.setLayoutParams(sbLp);

        captionInput = new EditText(this);
        captionInput.setHint("post".equals(mode) ? "Write a caption… (optional)" : "Add a caption…");
        captionInput.setHintTextColor(Color.parseColor("#88FFFFFF"));
        captionInput.setTextColor(Color.WHITE);
        captionInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        captionInput.setSingleLine(true);
        captionInput.setImeOptions(EditorInfo.IME_ACTION_SEND);
        captionInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        captionInput.setPadding(dp(16), dp(10), dp(16), dp(10));
        captionInput.setBackground(makePillBg(Color.parseColor("#1FFFFFFF"), Color.parseColor("#33FFFFFF")));
        captionInput.setOnEditorActionListener((tv, actionId, ev) -> {
            if (actionId == EditorInfo.IME_ACTION_SEND) {
                finishWithResult(false);
                return true;
            }
            return false;
        });
        LinearLayout.LayoutParams ciLp = new LinearLayout.LayoutParams(0, dp(44), 1f);
        ciLp.rightMargin = dp(8);
        sendBar.addView(captionInput, ciLp);

        sendBtn = new TextView(this);
        sendBtn.setText("post".equals(mode) ? "Use Media ➤" : "Send ➤");
        sendBtn.setTextColor(Color.WHITE);
        sendBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        sendBtn.setTypeface(Typeface.DEFAULT_BOLD);
        sendBtn.setGravity(Gravity.CENTER);
        sendBtn.setPadding(dp(18), 0, dp(18), 0);
        sendBtn.setBackground(makePillBg(Color.parseColor("#6654F5"), 0));
        sendBtn.setOnClickListener(v -> finishWithResult(false));
        sendBar.addView(sendBtn, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, dp(44)
        ));

        reviewFooter.addView(sendBar);
        reviewContainer.addView(reviewFooter);
        rootLayout.addView(reviewContainer);

        // Busy indicator overlay
        busySpinner = new ProgressBar(this);
        busySpinner.setVisibility(View.GONE);
        rootLayout.addView(busySpinner, new FrameLayout.LayoutParams(
            dp(42), dp(42), Gravity.CENTER
        ));

        setContentView(rootLayout);

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout, (v, insets) -> {
            Insets sys = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            v.setPadding(sys.left, sys.top, sys.right, sys.bottom);
            return insets;
        });

        updatePrivacyUi();
    }

    private void initCameraProvider() {
        ListenableFuture<ProcessCameraProvider> future = ProcessCameraProvider.getInstance(this);
        future.addListener(() -> {
            try {
                cameraProvider = future.get();
                bindCameraUseCases();
            } catch (Exception e) {
                Toast.makeText(this, "Could not start camera.", Toast.LENGTH_SHORT).show();
            }
        }, ContextCompat.getMainExecutor(this));
    }

    private void bindCameraUseCases() {
        if (cameraProvider == null) return;
        cameraProvider.unbindAll();
        torchOn = false;
        currentZoom = 1f;
        updateZoomChipStyles(1f);

        CameraSelector selector = new CameraSelector.Builder()
            .requireLensFacing(lensFacing)
            .build();

        Preview preview = new Preview.Builder().build();
        preview.setSurfaceProvider(previewView.getSurfaceProvider());

        imageCapture = new ImageCapture.Builder()
            .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
            .build();

        Recorder recorder = new Recorder.Builder()
            .setQualitySelector(QualitySelector.fromOrderedList(
                Arrays.asList(Quality.HD, Quality.SD),
                FallbackStrategy.lowerQualityOrHigherThan(Quality.SD)
            ))
            .setTargetVideoEncodingBitRate(2_200_000)
            .build();
        videoCapture = VideoCapture.withOutput(recorder);

        // Use window display rotation — always reliable even before view is laid out.
        // For portrait phone: ROTATION_0. CameraX ViewPort uses this + the Rational
        // to compute the correct crop rectangle on the camera sensor output.
        @SuppressWarnings("deprecation")
        int rotation = getWindowManager().getDefaultDisplay().getRotation();
        // 9:16 portrait viewport — matches the visible stage wrapper aspect ratio
        ViewPort viewPort = new ViewPort.Builder(new Rational(9, 16), rotation)
            .setScaleType(ViewPort.FILL_CENTER)
            .build();

        UseCaseGroup fullGroup = new UseCaseGroup.Builder()
            .addUseCase(preview)
            .addUseCase(imageCapture)
            .addUseCase(videoCapture)
            .setViewPort(viewPort)
            .build();

        try {
            camera = cameraProvider.bindToLifecycle(this, selector, fullGroup);
        } catch (Exception e) {
            // Legacy Camera2 fallback: bind Preview + ImageCapture without 3rd concurrent stream
            try {
                cameraProvider.unbindAll();
                videoCapture = null;
                UseCaseGroup photoOnly = new UseCaseGroup.Builder()
                    .addUseCase(preview)
                    .addUseCase(imageCapture)
                    .setViewPort(viewPort)
                    .build();
                camera = cameraProvider.bindToLifecycle(this, selector, photoOnly);
            } catch (Exception inner) {
                Toast.makeText(this, "Camera unavailable.", Toast.LENGTH_SHORT).show();
                return;
            }
        }

        if (camera != null) {
            ZoomState zs = camera.getCameraInfo().getZoomState().getValue();
            if (zs != null) {
                maxZoom = Math.min(4f, Math.max(1f, zs.getMaxZoomRatio()));
            } else {
                maxZoom = 4f;
            }
            // Enforce crisp 1.0x wide lens framing right at start
            camera.getCameraControl().setZoomRatio(1f);
            boolean hasFlash = camera.getCameraInfo().hasFlashUnit() && lensFacing == CameraSelector.LENS_FACING_BACK;
            flashBtn.setVisibility(hasFlash ? View.VISIBLE : View.GONE);
            flashBtn.setAlpha(0.9f);
            flashBtn.setBackground(makeCircleDrawable(Color.parseColor("#66000000")));
        }
    }

    private void setZoomRatio(float target) {
        if (camera == null) return;
        float clamped = Math.max(1f, Math.min(maxZoom, target));
        currentZoom = clamped;
        camera.getCameraControl().setZoomRatio(clamped);
        if (clamped > 1.06f) {
            zoomBadge.setVisibility(View.VISIBLE);
            zoomBadge.setText(String.format(Locale.US, "%.1f×", clamped));
        } else {
            zoomBadge.setVisibility(View.GONE);
        }
        updateZoomChipStyles(clamped);
    }

    private void updateZoomChipStyles(float zoom) {
        for (TextView tv : zoomChipViews) {
            float v = (float) tv.getTag();
            boolean active = Math.abs(zoom - v) < 0.2f;
            tv.setBackground(active ? makePillBg(Color.WHITE, 0) : null);
            tv.setTextColor(active ? Color.parseColor("#0B0C10") : Color.parseColor("#E6FFFFFF"));
        }
    }

    private void toggleTorch() {
        if (camera == null || !camera.getCameraInfo().hasFlashUnit()) return;
        torchOn = !torchOn;
        camera.getCameraControl().enableTorch(torchOn);
        flashBtn.setBackground(makeCircleDrawable(
            torchOn ? Color.parseColor("#FFD166") : Color.parseColor("#66000000")
        ));
        flashBtn.setTextColor(torchOn ? Color.BLACK : Color.WHITE);
    }

    private void flipCamera() {
        if (isRecording) return;
        lensFacing = (lensFacing == CameraSelector.LENS_FACING_BACK)
            ? CameraSelector.LENS_FACING_FRONT
            : CameraSelector.LENS_FACING_BACK;
        bindCameraUseCases();
    }

    private void triggerFocusAt(float x, float y) {
        if (camera == null) return;
        MeteringPoint point = previewView.getMeteringPointFactory().createPoint(x, y);
        FocusMeteringAction action = new FocusMeteringAction.Builder(point, FocusMeteringAction.FLAG_AF | FocusMeteringAction.FLAG_AE)
            .setAutoCancelDuration(2, TimeUnit.SECONDS)
            .build();
        camera.getCameraControl().startFocusAndMetering(action);

        focusRingView.setX(x - focusRingView.getWidth() / 2f);
        focusRingView.setY(y - focusRingView.getHeight() / 2f);
        focusRingView.setVisibility(View.VISIBLE);
        focusRingView.setScaleX(1.25f);
        focusRingView.setScaleY(1.25f);
        focusRingView.setAlpha(1f);
        focusRingView.animate().scaleX(1f).scaleY(1f).alpha(0f).setDuration(550L)
            .withEndAction(() -> focusRingView.setVisibility(View.GONE))
            .start();
    }

    private void takePhoto() {
        if (imageCapture == null || isRecording || isTakingPhoto) return;
        isTakingPhoto = true;
        shutterView.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
        flashOverlay.setVisibility(View.VISIBLE);
        flashOverlay.setAlpha(0.85f);
        flashOverlay.animate().alpha(0f).setDuration(180L)
            .withEndAction(() -> flashOverlay.setVisibility(View.GONE)).start();

        File dir = new File(getCacheDir(), "campus_cam");
        if (!dir.exists()) //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        File rawFile = new File(dir, "raw-" + System.currentTimeMillis() + ".jpg");
        File outFile = new File(dir, "campus-snap-" + System.currentTimeMillis() + ".jpg");

        ImageCapture.OutputFileOptions opts = new ImageCapture.OutputFileOptions.Builder(rawFile).build();
        busySpinner.setVisibility(View.VISIBLE);
        imageCapture.takePicture(opts, ioExecutor, new ImageCapture.OnImageSavedCallback() {
            @Override
            public void onImageSaved(@NonNull ImageCapture.OutputFileResults outputFileResults) {
                File finalFile = normalizeCapturedPhoto(rawFile, outFile);
                //noinspection ResultOfMethodCallIgnored
                rawFile.delete();
                mainHandler.post(() -> {
                    isTakingPhoto = false;
                    busySpinner.setVisibility(View.GONE);
                    if (finalFile == null || !finalFile.exists()) {
                        Toast.makeText(CampusCameraActivity.this, "Could not process photo.", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    capturedFile = finalFile;
                    capturedMime = "image/jpeg";
                    capturedName = finalFile.getName();
                    isVideoCaptured = false;
                    if (!isPaused) {
                        showReviewScreen();
                    }
                });
            }

            @Override
            public void onError(@NonNull ImageCaptureException exception) {
                mainHandler.post(() -> {
                    isTakingPhoto = false;
                    busySpinner.setVisibility(View.GONE);
                    Toast.makeText(CampusCameraActivity.this, "Photo capture failed.", Toast.LENGTH_SHORT).show();
                });
            }
        });
    }

    /** Rotate/flip by EXIF, enforce strict 9:16 portrait crop, cap to 1080x1920. */
    @Nullable
    private File normalizeCapturedPhoto(File src, File dst) {
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(src.getAbsolutePath(), bounds);
            int maxDim = Math.max(bounds.outWidth, bounds.outHeight);
            int sample = 1;
            while (maxDim / sample > 2400) {
                sample *= 2;
            }
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inSampleSize = sample;
            Bitmap decoded = BitmapFactory.decodeFile(src.getAbsolutePath(), opts);
            if (decoded == null) return null;

            ExifInterface exif = new ExifInterface(src.getAbsolutePath());
            int orient = exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
            Matrix matrix = new Matrix();
            switch (orient) {
                case ExifInterface.ORIENTATION_ROTATE_90:
                    matrix.postRotate(90);
                    break;
                case ExifInterface.ORIENTATION_ROTATE_180:
                    matrix.postRotate(180);
                    break;
                case ExifInterface.ORIENTATION_ROTATE_270:
                    matrix.postRotate(270);
                    break;
                case ExifInterface.ORIENTATION_FLIP_HORIZONTAL:
                    matrix.postScale(-1, 1);
                    break;
                case ExifInterface.ORIENTATION_TRANSPOSE:
                    matrix.postRotate(90);
                    matrix.postScale(-1, 1);
                    break;
                case ExifInterface.ORIENTATION_TRANSVERSE:
                    matrix.postRotate(270);
                    matrix.postScale(-1, 1);
                    break;
                case ExifInterface.ORIENTATION_FLIP_VERTICAL:
                    matrix.postScale(1, -1);
                    break;
            }
            if (lensFacing == CameraSelector.LENS_FACING_FRONT) {
                matrix.postScale(-1, 1);
            }

            Bitmap upright = Bitmap.createBitmap(decoded, 0, 0, decoded.getWidth(), decoded.getHeight(), matrix, true);
            if (upright != decoded) decoded.recycle();

            // Strict 9:16 center crop so output matches viewfinder 1:1
            int w = upright.getWidth();
            int h = upright.getHeight();
            float targetRatio = 9f / 16f;
            float srcRatio = w / (float) h;
            int cropW = w;
            int cropH = h;
            if (srcRatio > targetRatio) {
                cropW = Math.round(h * targetRatio);
            } else if (srcRatio < targetRatio) {
                cropH = Math.round(w / targetRatio);
            }
            int cx = Math.max(0, (w - cropW) / 2);
            int cy = Math.max(0, (h - cropH) / 2);
            Bitmap cropped = Bitmap.createBitmap(upright, cx, cy, cropW, cropH);
            if (cropped != upright) upright.recycle();

            // Scale cleanly to max 1080x1920
            int finalW = Math.min(1080, cropped.getWidth());
            int finalH = Math.round(finalW * 16f / 9f);
            Bitmap scaled = (cropped.getWidth() > 1080)
                ? Bitmap.createScaledBitmap(cropped, finalW, finalH, true)
                : cropped;
            if (scaled != cropped) cropped.recycle();

            try (FileOutputStream fos = new FileOutputStream(dst)) {
                scaled.compress(Bitmap.CompressFormat.JPEG, 92, fos);
                fos.flush();
            }
            scaled.recycle();
            return dst;
        } catch (Exception e) {
            return null;
        }
    }

    private void startVideoRecording() {
        if (videoCapture == null) {
            Toast.makeText(this, "Video recording is unavailable on this camera.", Toast.LENGTH_SHORT).show();
            return;
        }
        if (isRecording || isStoppingRecording || isTakingPhoto) return;
        File dir = new File(getCacheDir(), "campus_cam");
        if (!dir.exists()) //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        File mp4File = new File(dir, "campus-reel-" + System.currentTimeMillis() + ".mp4");

        isRecording = true;
        isStoppingRecording = false;
        recStartMs = System.currentTimeMillis();
        shutterView.setRecording(true);
        shutterView.setProgress(0f);
        zoomChipsRow.setVisibility(View.GONE);
        flipTopBtn.setVisibility(View.GONE);
        flipBottomBtn.setVisibility(View.INVISIBLE);
        if (captureModeRow != null) captureModeRow.setVisibility(View.GONE);
        peerOrRecPill.setBackground(makePillBg(Color.parseColor("#E11D48"), 0));
        peerOrRecPill.setText("● REC 00:00");
        hintText.setText(handsFreeVideoMode
            ? "Recording Reel… Slide up/down to zoom or tap to stop"
            : "Slide finger up or down to zoom · Release to preview");
        shutterView.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);

        PendingRecording pending = videoCapture.getOutput().prepareRecording(
            this,
            new FileOutputOptions.Builder(mp4File).build()
        );
        if (hasPermission(Manifest.permission.RECORD_AUDIO)) {
            pending = pending.withAudioEnabled();
        }

        activeRecording = pending.start(ContextCompat.getMainExecutor(this), event -> {
            if (event instanceof VideoRecordEvent.Finalize) {
                VideoRecordEvent.Finalize fin = (VideoRecordEvent.Finalize) event;
                mainHandler.removeCallbacks(recTicker);
                isRecording = false;
                isStoppingRecording = false;
                activeRecording = null;
                shutterView.setRecording(false);
                shutterView.setProgress(0f);
                resetRecordingChrome();

                if (!fin.hasError() && mp4File.exists() && mp4File.length() > 1024) {
                    capturedFile = mp4File;
                    capturedMime = "video/mp4";
                    capturedName = mp4File.getName();
                    isVideoCaptured = true;
                    if (!isPaused && !isFinishing() && !isDestroyed()) {
                        showReviewScreen();
                    }
                } else {
                    //noinspection ResultOfMethodCallIgnored
                    mp4File.delete();
                    Toast.makeText(this, "Hold longer to record a video.", Toast.LENGTH_SHORT).show();
                }
            }
        });

        mainHandler.post(recTicker);
    }

    private void stopVideoRecording() {
        if (!isRecording || isStoppingRecording) return;
        isStoppingRecording = true;
        mainHandler.removeCallbacks(recTicker);
        if (activeRecording != null) {
            activeRecording.stop();
        }
    }

    private String getIdleHeaderText() {
        if ("post".equals(mode)) {
            return handsFreeVideoMode ? "New Reel" : "Create Post / Reel";
        }
        return "Message " + peerName;
    }

    private String getIdleHintText() {
        if ("post".equals(mode) && handsFreeVideoMode) {
            return "Tap to record 9:16 Reel · Hold to slide zoom";
        }
        return "Tap for photo · Hold for video (slide up to zoom)";
    }

    private void updateCaptureModeUi() {
        if (modePhotoBtn == null || modeVideoBtn == null) return;
        modePhotoBtn.setBackground(!handsFreeVideoMode ? makePillBg(Color.WHITE, 0) : null);
        modePhotoBtn.setTextColor(!handsFreeVideoMode ? Color.parseColor("#0B0C10") : Color.parseColor("#D8FFFFFF"));
        modeVideoBtn.setBackground(handsFreeVideoMode ? makePillBg(Color.parseColor("#EF4444"), 0) : null);
        modeVideoBtn.setTextColor(Color.WHITE);
        if (peerOrRecPill != null && !isRecording) peerOrRecPill.setText(getIdleHeaderText());
        if (hintText != null && !isRecording) hintText.setText(getIdleHintText());
        if (shutterView != null) shutterView.invalidate();
    }

    private void resetRecordingChrome() {
        zoomChipsRow.setVisibility(View.VISIBLE);
        flipTopBtn.setVisibility(View.VISIBLE);
        flipBottomBtn.setVisibility(View.VISIBLE);
        if (captureModeRow != null) captureModeRow.setVisibility(View.VISIBLE);
        peerOrRecPill.setBackground(makePillBg(Color.parseColor("#77000000"), 0));
        peerOrRecPill.setText(getIdleHeaderText());
        hintText.setText(getIdleHintText());
    }

    private void showReviewScreen() {
        if (cameraProvider != null) {
            cameraProvider.unbindAll();
        }
        cameraContainer.setVisibility(View.GONE);
        reviewContainer.setVisibility(View.VISIBLE);
        captionInput.setText("");

        if ("post".equals(mode)) {
            sendToPill.setText(isVideoCaptured ? "Preview Reel" : "Preview Photo");
            sendBtn.setText(isVideoCaptured ? "Use Reel ➤" : "Use Photo ➤");
            privacyRow.setVisibility(View.GONE);
            onceNoteView.setVisibility(View.GONE);
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
        } else {
            sendToPill.setText("Send to " + peerName);
            sendBtn.setText("Send ➤");
            privacyRow.setVisibility(View.VISIBLE);
            updatePrivacyUi();
        }

        if (isVideoCaptured) {
            reviewImageView.setVisibility(View.GONE);
            reviewTextureView.setVisibility(View.VISIBLE);
            muteBtn.setVisibility(View.VISIBLE);
            reviewMuted = false;
            muteBtn.setText("🔊");
            if (reviewTextureView.isAvailable() && reviewTextureView.getSurfaceTexture() != null) {
                startVideoPlayback(reviewTextureView.getSurfaceTexture());
            }
        } else {
            releaseMediaPlayer();
            reviewTextureView.setVisibility(View.GONE);
            reviewImageView.setVisibility(View.VISIBLE);
            muteBtn.setVisibility(View.GONE);
            Bitmap bmp = BitmapFactory.decodeFile(capturedFile.getAbsolutePath());
            reviewImageView.setImageBitmap(bmp);
        }
    }

    private void startVideoPlayback(@NonNull SurfaceTexture surfaceTexture) {
        releaseMediaPlayer();
        if (capturedFile == null || !capturedFile.exists()) return;
        try {
            mediaPrepared = false;
            mediaSurface = new Surface(surfaceTexture);
            mediaPlayer = new MediaPlayer();
            mediaPlayer.setDataSource(capturedFile.getAbsolutePath());
            mediaPlayer.setSurface(mediaSurface);
            mediaPlayer.setLooping(true);
            mediaPlayer.setOnVideoSizeChangedListener((mp, vw, vh) -> adjustTextureAspect(vw, vh));
            mediaPlayer.setOnErrorListener((mp, what, extra) -> {
                releaseMediaPlayer();
                Toast.makeText(this, "Could not preview video.", Toast.LENGTH_SHORT).show();
                return true;
            });
            mediaPlayer.setOnPreparedListener(mp -> {
                mediaPrepared = true;
                float vol = reviewMuted ? 0f : 1f;
                mp.setVolume(vol, vol);
                if (!isPaused) {
                    mp.start();
                }
            });
            mediaPlayer.prepareAsync();
        } catch (Exception e) {
            releaseMediaPlayer();
            Toast.makeText(this, "Could not preview video.", Toast.LENGTH_SHORT).show();
        }
    }

    private void adjustTextureAspect(int videoW, int videoH) {
        if (videoW <= 0 || videoH <= 0) return;
        int viewW = reviewTextureView.getWidth();
        int viewH = reviewTextureView.getHeight();
        if (viewW <= 0 || viewH <= 0) return;

        float aspectRatio = (float) videoH / videoW;
        int newW = viewW;
        int newH = Math.round(viewW * aspectRatio);
        if (newH > viewH) {
            newH = viewH;
            newW = Math.round(viewH / aspectRatio);
        }
        Matrix m = new Matrix();
        float sx = newW / (float) viewW;
        float sy = newH / (float) viewH;
        m.setScale(sx, sy, viewW / 2f, viewH / 2f);
        reviewTextureView.setTransform(m);
    }

    private void toggleReviewMute() {
        reviewMuted = !reviewMuted;
        muteBtn.setText(reviewMuted ? "🔇" : "🔊");
        if (mediaPlayer != null && mediaPrepared) {
            try {
                float vol = reviewMuted ? 0f : 1f;
                mediaPlayer.setVolume(vol, vol);
            } catch (Exception ignored) {}
        }
    }

    private void releaseMediaPlayer() {
        mediaPrepared = false;
        if (mediaPlayer != null) {
            try {
                if (mediaPlayer.isPlaying()) mediaPlayer.stop();
                mediaPlayer.release();
            } catch (Exception ignored) {}
            mediaPlayer = null;
        }
        if (mediaSurface != null) {
            try {
                mediaSurface.release();
            } catch (Exception ignored) {}
            mediaSurface = null;
        }
    }

    private void returnToCamera() {
        releaseMediaPlayer();
        reviewImageView.setImageDrawable(null);
        if (capturedFile != null && capturedFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            capturedFile.delete();
        }
        capturedFile = null;
        reviewContainer.setVisibility(View.GONE);
        cameraContainer.setVisibility(View.VISIBLE);
        viewOnce = false;
        updatePrivacyUi();
        bindCameraUseCases();
    }

    private void updatePrivacyUi() {
        keepBtn.setBackground(!viewOnce ? makePillBg(Color.WHITE, 0) : makePillBg(Color.parseColor("#14FFFFFF"), Color.parseColor("#33FFFFFF")));
        keepBtn.setTextColor(!viewOnce ? Color.parseColor("#0B0C10") : Color.parseColor("#D8FFFFFF"));

        onceBtn.setBackground(viewOnce ? makePillBg(Color.parseColor("#6654F5"), 0) : makePillBg(Color.parseColor("#14FFFFFF"), Color.parseColor("#33FFFFFF")));
        onceBtn.setTextColor(Color.WHITE);

        onceNoteView.setVisibility(viewOnce && !"post".equals(mode) ? View.VISIBLE : View.GONE);
        if (viewOnce && !"post".equals(mode) && reviewContainer.getVisibility() == View.VISIBLE) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
        }
    }

    private void finishWithResult(boolean attachOnly) {
        if (capturedFile == null || !capturedFile.exists()) return;
        deliveredResult = true;
        releaseMediaPlayer();
        Intent res = new Intent();
        res.putExtra(RESULT_FILE_PATH, capturedFile.getAbsolutePath());
        res.putExtra(RESULT_MIME, capturedMime);
        res.putExtra(RESULT_NAME, capturedName);
        res.putExtra(RESULT_SIZE, capturedFile.length());
        res.putExtra(RESULT_CAPTION, captionInput.getText() != null ? captionInput.getText().toString().trim() : "");
        res.putExtra(RESULT_VIEW_ONCE, !"post".equals(mode) && viewOnce);
        res.putExtra(RESULT_ATTACH_ONLY, attachOnly);
        res.putExtra(RESULT_MEDIA_KIND, isVideoCaptured ? "video" : "photo");
        setResult(RESULT_OK, res);
        finish();
    }

    @Override
    protected void onPause() {
        super.onPause();
        isPaused = true;
        if (isRecording) stopVideoRecording();
        if (mediaPlayer != null && mediaPrepared) {
            try {
                if (mediaPlayer.isPlaying()) mediaPlayer.pause();
            } catch (Exception ignored) {}
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        isPaused = false;
        if (capturedFile != null && capturedFile.exists() && reviewContainer.getVisibility() != View.VISIBLE) {
            showReviewScreen();
            return;
        }
        if (mediaPlayer != null && mediaPrepared && reviewContainer.getVisibility() == View.VISIBLE) {
            try {
                if (!mediaPlayer.isPlaying()) mediaPlayer.start();
            } catch (Exception ignored) {}
        }
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        mainHandler.removeCallbacksAndMessages(null);
        releaseMediaPlayer();
        if (!deliveredResult && capturedFile != null && capturedFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            capturedFile.delete();
        }
        if (cameraProvider != null) {
            cameraProvider.unbindAll();
        }
        ioExecutor.shutdownNow();
    }

    // Helper views & drawables ------------------------------------------------

    private TextView makeCircleIcon(String glyph, float sp, int bgColor, int fgColor) {
        TextView tv = new TextView(this);
        tv.setText(glyph);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        tv.setTextColor(fgColor);
        tv.setGravity(Gravity.CENTER);
        tv.setBackground(makeCircleDrawable(bgColor));
        return tv;
    }

    private GradientDrawable makeCircleDrawable(int color) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(color);
        return d;
    }

    private GradientDrawable makePillBg(int fillColor, int strokeColor) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setCornerRadius(dp(999));
        d.setColor(fillColor);
        if (strokeColor != 0) {
            d.setStroke(dp(1), strokeColor);
        }
        return d;
    }

    private int dp(int val) {
        return Math.round(TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP, val, getResources().getDisplayMetrics()
        ));
    }

    /**
     * Unified Instagram Shutter View:
     *  - Tap (< 220ms) -> photo
     *  - Hold (>= 220ms) -> video + slide-up/down zoom
     */
    private final class ShutterButtonView extends View {
        private final Paint ringPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint arcPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint corePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF arcBounds = new RectF();
        private final RectF coreSquare = new RectF();

        private boolean recordingUi = false;
        private float progress = 0f;
        private boolean pointerDown = false;
        private boolean startedRecordingByHold = false;
        private boolean startedHandsFree = false;
        private float startRawY = 0f;
        private float baseZoom = 1f;
        private final Runnable holdTrigger = () -> {
            if (!pointerDown || isRecording) return;
            startedRecordingByHold = true;
            startedHandsFree = false;
            startVideoRecording();
        };

        ShutterButtonView(Context ctx) {
            super(ctx);
            ringPaint.setStyle(Paint.Style.STROKE);
            ringPaint.setStrokeWidth(dp(4));
            ringPaint.setColor(Color.WHITE);

            arcPaint.setStyle(Paint.Style.STROKE);
            arcPaint.setStrokeWidth(dp(4));
            arcPaint.setStrokeCap(Paint.Cap.ROUND);
            arcPaint.setColor(Color.parseColor("#EF4444"));

            corePaint.setStyle(Paint.Style.FILL);
            corePaint.setColor(Color.WHITE);
        }

        void setRecording(boolean rec) {
            recordingUi = rec;
            animate().scaleX(rec ? 1.12f : 1f).scaleY(rec ? 1.12f : 1f).setDuration(120L).start();
            invalidate();
        }

        void setProgress(float p) {
            progress = p;
            invalidate();
        }

        @Override
        protected void onDraw(@NonNull Canvas canvas) {
            float cx = getWidth() / 2f;
            float cy = getHeight() / 2f;
            float radius = Math.min(cx, cy) - dp(5);

            ringPaint.setColor(recordingUi ? Color.parseColor("#44FFFFFF") : Color.WHITE);
            canvas.drawCircle(cx, cy, radius, ringPaint);

            if (recordingUi) {
                arcBounds.set(cx - radius, cy - radius, cx + radius, cy + radius);
                canvas.drawArc(arcBounds, -90f, 360f * progress, false, arcPaint);
                corePaint.setColor(Color.parseColor("#EF4444"));
                float half = dp(14);
                coreSquare.set(cx - half, cy - half, cx + half, cy + half);
                canvas.drawRoundRect(coreSquare, dp(8), dp(8), corePaint);
            } else {
                corePaint.setColor(handsFreeVideoMode ? Color.parseColor("#EF4444") : Color.WHITE);
                canvas.drawCircle(cx, cy, radius - dp(7), corePaint);
            }
        }

        @SuppressLint("ClickableViewAccessibility")
        @Override
        public boolean onTouchEvent(MotionEvent event) {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    if (isRecording && startedHandsFree) {
                        stopVideoRecording();
                        startedHandsFree = false;
                        return true;
                    }
                    pointerDown = true;
                    startedRecordingByHold = false;
                    startedHandsFree = false;
                    startRawY = event.getRawY();
                    baseZoom = currentZoom;
                    getParent().requestDisallowInterceptTouchEvent(true);
                    mainHandler.removeCallbacks(holdTrigger);
                    mainHandler.postDelayed(holdTrigger, HOLD_DELAY_MS);
                    return true;

                case MotionEvent.ACTION_MOVE:
                    if (!pointerDown || (!startedRecordingByHold && !isRecording)) return true;
                    float dy = startRawY - event.getRawY();
                    float slideSpanPx = dp(180);
                    float nextZoom = baseZoom + (dy / slideSpanPx) * Math.max(1f, maxZoom - 1f);
                    setZoomRatio(nextZoom);
                    return true;

                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    if (!pointerDown) return true;
                    pointerDown = false;
                    mainHandler.removeCallbacks(holdTrigger);
                    getParent().requestDisallowInterceptTouchEvent(false);
                    if (startedRecordingByHold) {
                        stopVideoRecording();
                    } else if (event.getActionMasked() == MotionEvent.ACTION_UP) {
                        if (handsFreeVideoMode) {
                            startedHandsFree = true;
                            startVideoRecording();
                        } else {
                            takePhoto();
                        }
                    }
                    return true;
            }
            return super.onTouchEvent(event);
        }
    }
}
