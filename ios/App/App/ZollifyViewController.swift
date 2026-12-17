import UIKit
import Capacitor

/**
 * The Capacitor bridge, with this app's own plugins. Plugins that come from
 * npm packages register themselves; these live in the app target and must be
 * registered here.
 */
class ZollifyViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(SecureStorePlugin())
        bridge?.registerPluginInstance(DeviceLockPlugin())
    }
}
