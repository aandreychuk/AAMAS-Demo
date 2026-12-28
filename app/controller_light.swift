import Foundation
import GameController

final class ControllerLight {
    private var color = GCColor(red: 0, green: 1, blue: 0)

    func apply(to controller: GCController) {
        guard controller.extendedGamepad is GCDualSenseGamepad else { return }
        controller.light?.color = color
    }

    func setBrokenAgents(_ broken: Bool) {
        color = broken ? GCColor(red: 1, green: 0, blue: 0) : GCColor(red: 0, green: 1, blue: 0)
        GCController.controllers().forEach(apply)
    }
}

let light = ControllerLight()
GCController.shouldMonitorBackgroundEvents = true
let connectionObserver = NotificationCenter.default.addObserver(
    forName: .GCControllerDidConnect, object: nil, queue: .main
) { notification in
    if let controller = notification.object as? GCController {
        light.apply(to: controller)
    }
}
light.setBrokenAgents(false)

DispatchQueue.global().async {
    while let state = readLine() {
        guard state == "0" || state == "1" else { continue }
        DispatchQueue.main.async { light.setBrokenAgents(state == "1") }
    }
    DispatchQueue.main.async { exit(0) }
}
RunLoop.main.run()
