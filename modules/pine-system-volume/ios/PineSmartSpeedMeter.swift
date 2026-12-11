import Foundation
import ObjectiveC

private let TAP_CLASS_NAME = "PineVoiceBoostTap"
private let POLL_INTERVAL = DispatchTimeInterval.milliseconds(50)
private let POLL_LEEWAY = DispatchTimeInterval.milliseconds(25)

/// Class methods of `PineVoiceBoostTap`, which scripts/patch-expo-audio-voice-boost.js adds to
/// expo-audio's AudioTapProcessor.m. They are found at runtime, so an unpatched build still links
/// and simply reports no native Voice Boost.
private struct PineVoiceBoostTapMethods {
  typealias FloatGetter = @convention(c) (AnyClass, Selector) -> Float
  typealias SequenceGetter = @convention(c) (AnyClass, Selector) -> UInt32

  private static let rmsSelector = NSSelectorFromString("smartSpeedRms")
  private static let sequenceSelector = NSSelectorFromString("smartSpeedRmsSequence")

  let tapClass: AnyClass
  let readRms: FloatGetter
  let readSequence: SequenceGetter

  init?() {
    guard let tapClass = NSClassFromString(TAP_CLASS_NAME),
          let rmsMethod = class_getClassMethod(tapClass, Self.rmsSelector),
          let sequenceMethod = class_getClassMethod(tapClass, Self.sequenceSelector) else {
      return nil
    }
    self.tapClass = tapClass
    readRms = unsafeBitCast(method_getImplementation(rmsMethod), to: FloatGetter.self)
    readSequence = unsafeBitCast(method_getImplementation(sequenceMethod), to: SequenceGetter.self)
  }

  func rms() -> Float {
    return readRms(tapClass, Self.rmsSelector)
  }

  func sequence() -> UInt32 {
    return readSequence(tapClass, Self.sequenceSelector)
  }
}

/// Polls the Smart Speed level that the patched tap publishes through C atomics. The render
/// thread never runs Objective-C, Swift or JS work; this timer does the reading on its own queue.
/// All mutable state is confined to `queue`.
final class PineSmartSpeedMeter: @unchecked Sendable {
  private static let tapMethods = PineVoiceBoostTapMethods()

  /// True when the patched expo-audio tap (native Voice Boost and this meter) is compiled in.
  static var isTapPatchAvailable: Bool {
    return tapMethods != nil
  }

  private let queue = DispatchQueue(label: "com.spruceapp.smart-speed-meter")
  private var timer: DispatchSourceTimer?
  private var lastSequence: UInt32 = 0
  private var samplingEnabled = false
  private var onLevel: (@Sendable (Double) -> Void)?

  deinit {
    timer?.cancel()
  }

  func setSamplingEnabled(_ enabled: Bool) {
    queue.async {
      self.samplingEnabled = enabled
      self.updateTimer()
    }
  }

  func setLevelHandler(_ handler: (@Sendable (Double) -> Void)?) {
    queue.async {
      self.onLevel = handler
      self.updateTimer()
    }
  }

  func stop() {
    queue.sync {
      self.samplingEnabled = false
      self.onLevel = nil
      self.updateTimer()
    }
  }

  private func updateTimer() {
    let shouldRun = samplingEnabled && onLevel != nil && Self.tapMethods != nil
    if shouldRun == (timer != nil) {
      return
    }
    guard shouldRun else {
      timer?.cancel()
      timer = nil
      return
    }
    let source = DispatchSource.makeTimerSource(queue: queue)
    source.schedule(deadline: .now(), repeating: POLL_INTERVAL, leeway: POLL_LEEWAY)
    source.setEventHandler { [weak self] in
      self?.emitLevelIfNew()
    }
    source.resume()
    timer = source
  }

  /// The sequence only moves while the tap renders audio, so a paused player emits nothing.
  private func emitLevelIfNew() {
    guard let methods = Self.tapMethods, let onLevel else {
      return
    }
    let sequence = methods.sequence()
    guard sequence != lastSequence else {
      return
    }
    lastSequence = sequence
    onLevel(Double(methods.rms()))
  }
}
