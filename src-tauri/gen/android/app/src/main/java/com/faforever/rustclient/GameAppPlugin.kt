package com.faforever.rustclient

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.security.MessageDigest

// FAF's game app, the Android port of the game (faf-re), which the player
// installs: the client finds it by its package name and its signing
// certificate, and starts replays and offline games in it, nothing else. It
// never downloads or installs it. Its launcher contract is in faf-re's
// android/README.md ("The launcher's contract"); the client's side of it is in
// docs/notes/android-game-launch.md.
//
// - status: whether it is installed, signed by a certificate pinned here, and
//   open to this client (its status provider answers a caller it allows);
// - play: its exported `.action.PLAY`, for a result, with a token from the
//   status provider for that one start, and only the extras of a replay or an
//   offline game. The launcher's switches are checked here once more against
//   the allowlist that `faf_app::ports::game_app` keeps: no /gpgnet,
//   /hostgame or /joingame ever leaves the client.
private const val GAME_PACKAGE = "io.github.m3rt1n99.fafre"
private const val STATUS_AUTHORITY = "$GAME_PACKAGE.status"
private const val ACTION_PLAY = "$GAME_PACKAGE.action.PLAY"
private const val EXTRA = "$GAME_PACKAGE.extra."

// The SHA-256 of each certificate whose game app the client starts, lower-case
// hex. A package of this name signed by anything else is reported and never
// started or asked anything.
//
// The one entry is the key that signs M3RT1N99's test builds of the game app
// (faf-re releases android-v0.12.0 to android-v0.17.1). It stands in until
// faf-re publishes official Android builds, whose certificate replaces it here:
// that is the maintainers' decision, not this file's.
private val GAME_SIGNERS = listOf(
  "d6fc846e55052b8ac69985e5b0692a7a5756f9410533f2d0f3dbf6bfc7d3fe4a",
)

// A map folder name as the contract takes it (`ports::game_app::contract_map_name`).
private val MAP_NAME = Regex("^[a-z0-9_.-]{1,64}$")

// `/replay`'s one value: a live replay this client serves on the loopback.
private val LIVE_REPLAY = Regex("^gpgnet://(?:127\\.0\\.0\\.1|localhost):(\\d{1,5})/\\d{1,10}/[A-Za-z0-9_.-]{1,64}\\.SCFAreplay$")

// The folder the Rust side hands a replay over in (`game_app::GameAppLauncher`),
// in the cache the file provider shares (`res/xml/file_paths.xml`).
private const val REPLAY_FOLDER = "game-app-replay"

@InvokeArg
class PlayArgs {
  var gameVersion: Int? = null
  var map: String? = null
  var arguments: Array<String> = emptyArray()
  var replayPath: String? = null
}

@TauriPlugin
class GameAppPlugin(private val activity: Activity) : Plugin(activity) {
  // Whether the game app is there, whether its signer is one pinned above,
  // whether it lets this client in, and whether a game runs in it now.
  @Command
  fun status(invoke: Invoke) {
    val status = JSObject()
    val info = try {
      activity.packageManager.getPackageInfo(GAME_PACKAGE, 0)
    } catch (missing: PackageManager.NameNotFoundException) {
      null
    }
    status.put("installed", info != null)
    if (info == null) {
      invoke.resolve(status)
      return
    }
    status.put("versionName", info.versionName ?: "")
    val signerKnown = signedByKnownCertificate()
    status.put("signerKnown", signerKnown)
    // An app of another signer is asked nothing: its provider could answer
    // whatever it likes.
    if (!signerKnown) {
      invoke.resolve(status)
      return
    }
    // A game app from before the contract has no status provider.
    if (activity.packageManager.resolveContentProvider(STATUS_AUTHORITY, 0) == null) {
      status.put("contract", "none")
      invoke.resolve(status)
      return
    }
    // A caller it does not allow gets the columns and no row.
    val gameRunning = gameRunning()
    status.put("contract", if (gameRunning == null) "refused" else "open")
    status.put("gameRunning", gameRunning == true)
    invoke.resolve(status)
  }

  // Start a replay or an offline game. The answer comes when the game ends or
  // when the game app refuses the start (`played`).
  @Command
  fun play(invoke: Invoke) {
    val args = invoke.parseArgs(PlayArgs::class.java)
    refusal(args)?.let {
      invoke.reject("the client does not start this in the game app: $it")
      return
    }
    // The status may be older than this start: the signer is checked again.
    if (!signedByKnownCertificate()) {
      invoke.reject("the game app is not signed by a certificate the client knows")
      return
    }
    val intent = Intent(ACTION_PLAY).setPackage(GAME_PACKAGE)
    playToken()?.let { intent.putExtra("${EXTRA}TOKEN", it) }
    args.gameVersion?.let { intent.putExtra("${EXTRA}GAME_VERSION", it) }
    args.map?.let { intent.putExtra("${EXTRA}MAP", it) }
    if (args.arguments.isNotEmpty()) {
      intent.putExtra("${EXTRA}LAUNCHER_ARGUMENTS", args.arguments)
    }
    // A replay goes as the intent's data, which the game app is let read
    // for this start alone.
    args.replayPath?.let { path ->
      intent.setData(FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", File(path)))
      intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    try {
      startActivityForResult(invoke, intent, "played")
    } catch (missing: ActivityNotFoundException) {
      invoke.reject("the game app cannot be started from here")
    }
  }

  // How a start ended: `RESULT_FIRST_USER` with the game app's `failure` code
  // and `message` when it refused, else nothing more.
  @ActivityCallback
  fun played(invoke: Invoke, result: ActivityResult) {
    val end = JSObject()
    end.put("resultCode", result.resultCode)
    result.data?.getStringExtra("failure")?.let { end.put("failure", it) }
    result.data?.getStringExtra("message")?.let { end.put("message", it) }
    invoke.resolve(end)
  }

  // Why `args` is no start the Android client makes, or null. The same rules
  // as `faf_app::ports::game_app::check_arguments`, kept here too so that no
  // code path in Rust can send a lobby switch past this file.
  private fun refusal(args: PlayArgs): String? {
    args.map?.let { if (!MAP_NAME.matches(it) || it == "." || it == "..") return "the map name $it" }
    args.gameVersion?.let { if (it < 1) return "the game version $it" }
    val words = args.arguments
    var index = 0
    var liveReplay = false
    while (index < words.size) {
      val switch = words[index]
      if (switch != "/replay" || liveReplay) return "the switch $switch"
      val value = words.getOrNull(index + 1) ?: return "$switch without its value"
      val port = LIVE_REPLAY.matchEntire(value)?.groupValues?.get(1)?.toIntOrNull()
      if (port == null || port !in 1..65535) return "$switch with the value $value"
      liveReplay = true
      index += 2
    }
    args.replayPath?.let { path ->
      if (liveReplay) return "a replay file and a live replay in one start"
      val folder = File(activity.cacheDir, REPLAY_FOLDER).canonicalFile
      if (File(path).canonicalFile.parentFile != folder) return "a replay outside the client's hand-over folder"
    }
    return null
  }

  // Whether the game app is signed by a certificate pinned above, by one
  // signer: from Android 9 the package manager's own check, which also knows
  // a rotated key's past and gives a package of several signers none of
  // theirs; before it the same rule by hand.
  private fun signedByKnownCertificate(): Boolean {
    val manager = activity.packageManager
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        GAME_SIGNERS.any { manager.hasSigningCertificate(GAME_PACKAGE, bytes(it), PackageManager.CERT_INPUT_SHA256) }
      } else {
        @Suppress("DEPRECATION")
        val signatures = manager.getPackageInfo(GAME_PACKAGE, PackageManager.GET_SIGNATURES).signatures
        signatures != null && signatures.size == 1 && GAME_SIGNERS.contains(sha256(signatures[0].toByteArray()))
      }
    } catch (missing: PackageManager.NameNotFoundException) {
      false
    }
  }

  // The status provider's `game_running`, or null when it answered nothing
  // (a caller it does not allow).
  private fun gameRunning(): Boolean? = try {
    activity.contentResolver
      .query(Uri.parse("content://$STATUS_AUTHORITY/game_data"), null, null, null, null)
      ?.use { cursor ->
        if (!cursor.moveToFirst()) return@use null
        val column = cursor.getColumnIndex("game_running")
        column >= 0 && cursor.getLong(column) == 1L
      }
  } catch (refused: SecurityException) {
    null
  }

  // The game app's token for one start within 60 s, or null where it gives
  // none (a caller it does not allow). A start without one is refused with
  // CALLER, which says why.
  private fun playToken(): String? = try {
    activity.contentResolver
      .call(Uri.parse("content://$STATUS_AUTHORITY"), "play_token", null, null)
      ?.getString("token")
  } catch (refused: SecurityException) {
    null
  } catch (unknown: IllegalArgumentException) {
    null
  }

  private fun sha256(data: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }

  private fun bytes(hex: String): ByteArray =
    ByteArray(hex.length / 2) { hex.substring(2 * it, 2 * it + 2).toInt(16).toByte() }
}
