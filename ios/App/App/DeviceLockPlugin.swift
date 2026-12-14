import Foundation
import LocalAuthentication
import Capacitor

/**
 * The device's own lock, for the app lock of a shop that runs on this device
 * only (apps/web/src/lib/app-lock.ts). The iOS side of
 * android/.../DeviceLockPlugin.kt: iOS asks for Face ID, Touch ID or the
 * passcode, and this only hears whether the person passed.
 *
 * .deviceOwnerAuthentication, not ...WithBiometrics: it falls back to the
 * passcode, so a device without Face ID or Touch ID can still unlock, as on
 * Android where the PIN or pattern always works.
 */
@objc(DeviceLockPlugin)
public class DeviceLockPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "DeviceLockPlugin"
    public let jsName = "DeviceLock"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authenticate", returnType: CAPPluginReturnPromise),
    ]

    @objc func isAvailable(_ call: CAPPluginCall) {
        var error: NSError?
        let available = LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: &error)
        call.resolve(["available": available])
    }

    @objc func authenticate(_ call: CAPPluginCall) {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            return call.resolve(["ok": false])
        }
        // iOS shows the app's name as the title itself; the reason must not be empty.
        let description = call.getString("description") ?? ""
        let reason = description.isEmpty ? (call.getString("title") ?? "Zollify") : description
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
            call.resolve(["ok": ok])
        }
    }
}
