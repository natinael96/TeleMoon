package com.example.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File

/** What needs Android itself: access to folders the user picked, and installing an update. */
class MainActivity : FlutterActivity() {
    private var waiting: MethodChannel.Result? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "telemoon/storage").setMethodCallHandler { call, result ->
            when (call.method) {
                "hasAccess" -> result.success(hasAccess())
                "askAccess" -> askAccess(result)
                "installApk" -> installApk(call.arguments as String, result)
                else -> result.notImplemented()
            }
        }
    }

    private fun hasAccess(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        }

    private fun askAccess(result: MethodChannel.Result) {
        if (hasAccess()) return result.success(true)
        waiting?.success(false)
        waiting = result
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                startActivityForResult(
                    Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:$packageName")), REQUEST)
            } catch (_: android.content.ActivityNotFoundException) {
                startActivityForResult(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION), REQUEST)
            }
        } else {
            requestPermissions(
                arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE), REQUEST)
        }
    }

    private var apkWaiting: Pair<String, MethodChannel.Result>? = null

    /** Hands a downloaded update to Android's installer, which asks the user to confirm. */
    private fun installApk(path: String, result: MethodChannel.Result) {
        if (mayInstall()) return openInstaller(path, result)
        apkWaiting?.second?.success(false)
        apkWaiting = path to result
        startActivityForResult(
            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")), REQUEST_INSTALL)
    }

    private fun mayInstall() = Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls()

    private fun openInstaller(path: String, result: MethodChannel.Result) {
        val uri = FileProvider.getUriForFile(this, "$packageName.updates", File(path))
        startActivity(
            Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
        result.success(true)
    }

    private fun installAnswer() {
        val (path, result) = apkWaiting ?: return
        apkWaiting = null
        if (mayInstall()) openInstaller(path, result) else result.success(false)
    }

    private fun answer() {
        waiting?.success(hasAccess())
        waiting = null
    }

    @Deprecated("Flutter's activity still uses it")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        when (requestCode) {
            REQUEST -> answer()
            REQUEST_INSTALL -> installAnswer()
            else -> super.onActivityResult(requestCode, resultCode, data)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (requestCode == REQUEST) answer() else super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    }

    private companion object {
        const val REQUEST = 4711
        const val REQUEST_INSTALL = 4712
    }
}
