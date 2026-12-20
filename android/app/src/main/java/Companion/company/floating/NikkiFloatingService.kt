package Companion.company.floating

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.PixelFormat
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.view.Gravity
import android.view.LayoutInflater
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.NotificationCompat
import Companion.company.MainActivity
import Companion.company.R
import Companion.company.usage.AppUsageTrackerService
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.TimeZone
import java.util.concurrent.Executors

class NikkiFloatingService : Service() {

    private var windowManager: WindowManager? = null
    private var floatingView: View? = null
    private var isExpanded = false

    private val mainHandler = Handler(Looper.getMainLooper())
    private val networkExecutor = Executors.newSingleThreadExecutor()

    private var bubbleCard: LinearLayout? = null
    private var tvMessage: TextView? = null

    private var activeNudgeId: String? = null
    private var activeTrigger: String = "general_checkin"
    private var activeMessage: String? = null
    private var activeMetadata: JSONObject = JSONObject()
    private var snoozedUntilMs: Long = 0L
    private var isScreenInteractive: Boolean = true
    private var isPollScheduled: Boolean = false

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    isScreenInteractive = false
                    stopPolling()
                }
                Intent.ACTION_SCREEN_ON, Intent.ACTION_USER_PRESENT -> {
                    isScreenInteractive = true
                    startPolling()
                }
            }
        }
    }

    private val pollRunnable = object : Runnable {
        override fun run() {
            if (!isScreenInteractive) {
                isPollScheduled = false
                return
            }
            fetchActiveNudge(showBubbleOnResult = false)
            mainHandler.postDelayed(this, POLL_INTERVAL_MS)
        }
    }

    companion object {
        @Volatile
        var isRunning: Boolean = false
            private set

        private const val CHANNEL_ID = "companion_floating_presence"
        private const val NOTIFICATION_ID = 2001
        private const val POLL_INTERVAL_MS = 5 * 60_000L // 5 min battery-friendly poll
        private const val DEFAULT_BASE_URL = "https://companion-app-pied-chi.vercel.app"
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        isScreenInteractive = pm?.isInteractive ?: true

        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            registerReceiver(screenReceiver, filter)
        }

        startForeground(NOTIFICATION_ID, createForegroundNotification())
        initFloatingOverlay()
        startPolling()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    private fun startPolling() {
        if (isPollScheduled) return
        isPollScheduled = true
        mainHandler.removeCallbacks(pollRunnable)
        mainHandler.postDelayed(pollRunnable, 3_000L)
    }

    private fun stopPolling() {
        isPollScheduled = false
        mainHandler.removeCallbacks(pollRunnable)
    }

    private fun createForegroundNotification(): Notification {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Nikki Floating Presence",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Shows that Nikki's companion presence is active on your screen"
                setShowBadge(false)
            }
            val manager = getSystemService(NotificationManager::class.java)
            manager?.createNotificationChannel(channel)
        }

        val openIntent = Intent(this, MainActivity::class.java)
        val pendingIntent = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.floating_service_notification_title))
            .setContentText(getString(R.string.floating_service_notification_text))
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentIntent(pendingIntent)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .build()
    }

    @SuppressLint("InflateParams", "ClickableViewAccessibility")
    private fun initFloatingOverlay() {
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager

        floatingView = LayoutInflater.from(this).inflate(R.layout.layout_floating_nikki, null)

        val layoutFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            layoutFlag,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = 40
            y = 220
        }

        val avatarContainer = floatingView?.findViewById<FrameLayout>(R.id.avatarContainer)
        bubbleCard = floatingView?.findViewById(R.id.bubbleCard)
        tvMessage = floatingView?.findViewById(R.id.tvNikkiMessage)

        val btnTalk = floatingView?.findViewById<Button>(R.id.btnFloatingTalk)
        val btnDoingNow = floatingView?.findViewById<Button>(R.id.btnFloatingDoingNow)
        val btnSnooze10 = floatingView?.findViewById<Button>(R.id.btnFloatingSnooze10)
        val btnSnooze25 = floatingView?.findViewById<Button>(R.id.btnFloatingSnooze25)
        val btnDismiss = floatingView?.findViewById<Button>(R.id.btnFloatingDismiss)

        btnTalk?.setOnClickListener {
            handleTalkToNikki()
        }

        btnDoingNow?.setOnClickListener {
            handleDoingNow()
        }

        btnSnooze10?.setOnClickListener {
            handleSnooze(10)
        }

        btnSnooze25?.setOnClickListener {
            handleSnooze(25)
        }

        btnDismiss?.setOnClickListener {
            handleDismiss()
        }

        // Drag & Touch gestures with screen clamping
        var initialX = 0
        var initialY = 0
        var initialTouchX = 0f
        var initialTouchY = 0f
        var isClick = true

        avatarContainer?.setOnTouchListener { _, event ->
            val metrics = resources.displayMetrics
            val maxX = (metrics.widthPixels - (floatingView?.width ?: 160)).coerceAtLeast(0)
            val maxY = (metrics.heightPixels - (floatingView?.height ?: 160)).coerceAtLeast(0)

            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    initialX = params.x
                    initialY = params.y
                    initialTouchX = event.rawX
                    initialTouchY = event.rawY
                    isClick = true
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (event.rawX - initialTouchX).toInt()
                    val dy = (event.rawY - initialTouchY).toInt()
                    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
                        isClick = false
                    }
                    params.x = (initialX + dx).coerceIn(0, maxX)
                    params.y = (initialY + dy).coerceIn(0, maxY)
                    windowManager?.updateViewLayout(floatingView, params)
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (isClick) {
                        isExpanded = !isExpanded
                        if (isExpanded) {
                            showBubbleWithCurrentOrFreshNudge()
                        } else {
                            bubbleCard?.visibility = View.GONE
                        }
                    }
                    true
                }
                else -> false
            }
        }

        try {
            windowManager?.addView(floatingView, params)
        } catch (_: Exception) {}
    }

    private fun getAuthContext(): Triple<String, String, String>? {
        val prefs = getSharedPreferences(AppUsageTrackerService.PREFS_NAME, Context.MODE_PRIVATE)
        val token = prefs.getString(AppUsageTrackerService.KEY_ID_TOKEN, null) ?: return null
        val baseUrl = prefs.getString(AppUsageTrackerService.KEY_API_BASE_URL, null)
            ?.takeIf { it.isNotBlank() }
            ?: getString(R.string.companion_web_url).takeIf { it.isNotBlank() }
            ?: DEFAULT_BASE_URL
        val tz = prefs.getString(AppUsageTrackerService.KEY_TIMEZONE, null)
            ?.takeIf { it.isNotBlank() }
            ?: TimeZone.getDefault().id
        return Triple(token, baseUrl.trimEnd('/'), tz)
    }

    private fun showBubbleWithCurrentOrFreshNudge() {
        val currentMsg = activeMessage
        if (!currentMsg.isNullOrBlank()) {
            tvMessage?.text = currentMsg
            bubbleCard?.visibility = View.VISIBLE
            return
        }
        tvMessage?.text = "Heyyy! Checking in on your day ✨"
        bubbleCard?.visibility = View.VISIBLE
        fetchActiveNudge(showBubbleOnResult = true)
    }

    private fun hideBubble() {
        isExpanded = false
        bubbleCard?.visibility = View.GONE
    }

    private fun fetchActiveNudge(showBubbleOnResult: Boolean) {
        if (System.currentTimeMillis() < snoozedUntilMs) return
        val auth = getAuthContext() ?: return
        val (idToken, baseUrl, timezone) = auth

        networkExecutor.execute {
            try {
                val encodedTz = URLEncoder.encode(timezone, "UTF-8")
                val url = URL("$baseUrl/api/nikki/nudge?evaluate=1&timezone=$encodedTz")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    setRequestProperty("Authorization", "Bearer $idToken")
                    connectTimeout = 8_000
                    readTimeout = 8_000
                }
                val code = conn.responseCode
                if (code in 200..299) {
                    val text = BufferedReader(InputStreamReader(conn.inputStream)).use { it.readText() }
                    val data = JSONObject(text).optJSONObject("data")
                    if (data != null && data.has("message")) {
                        val id = data.optString("id", "").takeIf { it.isNotBlank() }
                        val msg = data.optString("message", "").takeIf { it.isNotBlank() }
                        val trig = data.optString("trigger", "general_checkin")
                        val meta = data.optJSONObject("metadata") ?: JSONObject()
                        if (msg != null) {
                            val isNew = id != null && id != activeNudgeId
                            activeNudgeId = id
                            activeTrigger = trig
                            activeMessage = msg
                            activeMetadata = meta

                            if (showBubbleOnResult || isNew) {
                                mainHandler.post {
                                    tvMessage?.text = msg
                                    isExpanded = true
                                    bubbleCard?.visibility = View.VISIBLE
                                }
                            }
                        }
                    }
                }
                conn.disconnect()
            } catch (_: Exception) {
                // Non-fatal: keep existing state
            }
        }
    }

    private fun postNudgeAction(
        action: String,
        minutes: Int? = null,
        onComplete: ((JSONObject?) -> Unit)? = null
    ) {
        val auth = getAuthContext()
        if (auth == null) {
            onComplete?.invoke(null)
            return
        }
        val (idToken, baseUrl, timezone) = auth
        val nudgeId = activeNudgeId
        val trigger = activeTrigger
        val message = activeMessage
        val metadata = activeMetadata

        networkExecutor.execute {
            var responseData: JSONObject? = null
            try {
                val url = URL("$baseUrl/api/nikki/nudge/action")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    setRequestProperty("Authorization", "Bearer $idToken")
                    setRequestProperty("Content-Type", "application/json")
                    doOutput = true
                    connectTimeout = 8_000
                    readTimeout = 8_000
                }
                val payload = JSONObject().apply {
                    put("action", action)
                    if (!nudgeId.isNullOrBlank()) put("nudgeId", nudgeId)
                    put("trigger", trigger)
                    if (!message.isNullOrBlank()) put("message", message)
                    put("metadata", metadata)
                    if (minutes != null) put("minutes", minutes)
                    put("timezone", timezone)
                }
                OutputStreamWriter(conn.outputStream).use { it.write(payload.toString()) }
                if (conn.responseCode in 200..299) {
                    val text = BufferedReader(InputStreamReader(conn.inputStream)).use { it.readText() }
                    responseData = JSONObject(text).optJSONObject("data")
                }
                conn.disconnect()
            } catch (_: Exception) {
                // Non-fatal
            }
            mainHandler.post {
                onComplete?.invoke(responseData)
            }
        }
    }

    private fun openCompanionPath(path: String) {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra(MainActivity.EXTRA_TARGET_PATH, path)
        }
        startActivity(intent)
    }

    private fun handleTalkToNikki() {
        val existingConvId = activeMetadata.optString("conversationId", "").takeIf { it.isNotBlank() }
        hideBubble()
        if (existingConvId != null) {
            activeNudgeId = null
            activeMessage = null
            openCompanionPath("/dashboard?conversationId=${URLEncoder.encode(existingConvId, "UTF-8")}")
            return
        }
        postNudgeAction("talk") { data ->
            val convId = data?.optString("conversationId", "")?.takeIf { it.isNotBlank() }
            activeNudgeId = null
            activeMessage = null
            val path = if (convId != null) {
                "/dashboard?conversationId=${URLEncoder.encode(convId, "UTF-8")}"
            } else {
                "/dashboard"
            }
            openCompanionPath(path)
        }
    }

    private fun handleDoingNow() {
        val meta = activeMetadata
        val taskId = meta.optString("taskId", "").takeIf { it.isNotBlank() }
            ?: meta.optString("targetId", "").takeIf { it.isNotBlank() }
        val itemTitle = meta.optString("itemTitle", "").takeIf { it.isNotBlank() }
            ?: meta.optString("taskTitle", "").takeIf { it.isNotBlank() }
            ?: meta.optString("targetTitle", "").takeIf { it.isNotBlank() }
            ?: meta.optString("activityTitle", "").takeIf { it.isNotBlank() }

        hideBubble()
        postNudgeAction("start") {
            activeNudgeId = null
            activeMessage = null
            val sb = StringBuilder("/focus?autostart=1")
            if (taskId != null) {
                sb.append("&taskId=").append(URLEncoder.encode(taskId, "UTF-8"))
            }
            if (itemTitle != null) {
                sb.append("&title=").append(URLEncoder.encode(itemTitle, "UTF-8"))
            }
            openCompanionPath(sb.toString())
        }
    }

    private fun handleSnooze(minutes: Int) {
        snoozedUntilMs = System.currentTimeMillis() + minutes * 60_000L
        hideBubble()
        postNudgeAction("snooze", minutes = minutes) {
            activeNudgeId = null
            activeMessage = null
        }
    }

    private fun handleDismiss() {
        hideBubble()
        postNudgeAction("dismiss") {
            activeNudgeId = null
            activeMessage = null
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        isRunning = false
        stopPolling()
        try {
            unregisterReceiver(screenReceiver)
        } catch (_: Exception) {}
        networkExecutor.shutdownNow()
        floatingView?.let {
            try {
                windowManager?.removeView(it)
            } catch (_: Exception) {}
        }
    }
}
