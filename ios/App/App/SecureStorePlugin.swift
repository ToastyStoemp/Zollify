import Foundation
import Security
import Capacitor

/**
 * Short secrets for the web layer (packages/platform/src/secure-store.ts):
 * the refresh token, shared-till grants and the offline PIN checks. The iOS
 * side of android/.../SecureStorePlugin.kt, with the same methods and answers.
 *
 * Each value is a Keychain item, which iOS encrypts with a key held in the
 * Secure Enclave. AfterFirstUnlockThisDeviceOnly: readable after the first
 * unlock since boot, so a till can start unattended, and never copied to a
 * backup or another device.
 *
 * Keychain items outlive an uninstall, Android's private files do not. So the
 * first start of a fresh install clears what an earlier install left, marked
 * by a UserDefaults flag that the uninstall does remove: a reinstalled app
 * must not wake up signed in to a shop it forgot.
 *
 * Every failure is reported to the caller, which falls back to its old storage.
 */
@objc(SecureStorePlugin)
public class SecureStorePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SecureStorePlugin"
    public let jsName = "SecureStore"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getAll", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "set", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
    ]

    private static let service = "zollify.secure-store.v1"
    private static let installedFlag = "zollify.secure-store.installed"
    private let lock = NSLock()

    private func base() -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: Self.service]
    }

    /** Clears what an earlier install left, once per install. Call with the lock held. */
    private func forgetEarlierInstall() throws {
        if UserDefaults.standard.bool(forKey: Self.installedFlag) { return }
        let status = SecItemDelete(base() as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status) }
        UserDefaults.standard.set(true, forKey: Self.installedFlag)
    }

    @objc func getAll(_ call: CAPPluginCall) {
        lock.lock()
        defer { lock.unlock() }
        do {
            try forgetEarlierInstall()
            var query = base()
            query[kSecMatchLimit as String] = kSecMatchLimitAll
            query[kSecReturnAttributes as String] = true
            query[kSecReturnData as String] = true
            var out: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &out)
            var values: [String: String] = [:]
            var unreadable = 0
            if status == errSecSuccess {
                for item in (out as? [[String: Any]]) ?? [] {
                    guard let name = item[kSecAttrAccount as String] as? String else { continue }
                    if let data = item[kSecValueData as String] as? Data, let text = String(data: data, encoding: .utf8) {
                        values[name] = text
                    } else {
                        unreadable += 1
                    }
                }
            } else if status != errSecItemNotFound {
                throw KeychainError(status)
            }
            call.resolve(["values": values, "unreadable": unreadable])
        } catch {
            call.reject("Secure store unavailable: \(error)")
        }
    }

    @objc func get(_ call: CAPPluginCall) {
        guard let name = call.getString("key") else { return call.reject("key required") }
        lock.lock()
        defer { lock.unlock() }
        do {
            try forgetEarlierInstall()
            var query = base()
            query[kSecAttrAccount as String] = name
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            query[kSecReturnData as String] = true
            var out: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &out)
            // A missing value is left out; the caller reads that as null.
            if status == errSecItemNotFound { return call.resolve() }
            guard status == errSecSuccess, let data = out as? Data, let text = String(data: data, encoding: .utf8) else {
                throw KeychainError(status)
            }
            call.resolve(["value": text])
        } catch {
            call.reject("Could not read: \(error)")
        }
    }

    @objc func set(_ call: CAPPluginCall) {
        guard let name = call.getString("key") else { return call.reject("key required") }
        guard let value = call.getString("value") else { return call.reject("value required") }
        lock.lock()
        defer { lock.unlock() }
        do {
            try forgetEarlierInstall()
            var query = base()
            query[kSecAttrAccount as String] = name
            let data = Data(value.utf8)
            // Update in place, so a failed write never leaves the old value deleted.
            var status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
            if status == errSecItemNotFound {
                query[kSecValueData as String] = data
                query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                status = SecItemAdd(query as CFDictionary, nil)
            }
            guard status == errSecSuccess else { throw KeychainError(status) }
            call.resolve()
        } catch {
            call.reject("Could not save: \(error)")
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        guard let name = call.getString("key") else { return call.reject("key required") }
        lock.lock()
        defer { lock.unlock() }
        var query = base()
        query[kSecAttrAccount as String] = name
        let status = SecItemDelete(query as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound { call.resolve() } else { call.reject("Could not remove: \(KeychainError(status))") }
    }

    @objc func clear(_ call: CAPPluginCall) {
        lock.lock()
        defer { lock.unlock() }
        let status = SecItemDelete(base() as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound { call.resolve() } else { call.reject("Could not clear: \(KeychainError(status))") }
    }
}

private struct KeychainError: Error, CustomStringConvertible {
    let status: OSStatus
    init(_ status: OSStatus) { self.status = status }
    var description: String { (SecCopyErrorMessageString(status, nil) as String?) ?? "Keychain error \(status)" }
}
