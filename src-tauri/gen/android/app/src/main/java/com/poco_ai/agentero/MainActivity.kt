package com.poco_ai.agentero

import android.os.Bundle
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    // Wry puts the WebView in this AppCompat content frame. Keep it clear of
    // the system bars even on WebViews that report zero CSS safe-area insets.
    val content = requireNotNull(findViewById<View>(android.R.id.content))
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val safeArea = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      view.setPadding(safeArea.left, safeArea.top, safeArea.right, safeArea.bottom)
      // Keep IME insets available to the WebView. The Android mobile shell
      // does not apply CSS safe-area padding on top of this frame.
      insets
    }
    ViewCompat.requestApplyInsets(content)
  }
}
