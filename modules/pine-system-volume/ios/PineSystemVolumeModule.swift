import AVFoundation
import AVKit
import ExpoModulesCore
import MediaPlayer
import Speech
import UIKit

private let VOLUME_CHANGE_EVENT = "onVolumeChange"
private let VOICE_RESULT_EVENT = "onVoiceResult"
private let VOICE_STATE_EVENT = "onVoiceState"
private let VOICE_ERROR_EVENT = "onVoiceError"
private let SMART_SPEED_RMS_EVENT = "onSmartSpeedRms"
private let VOICE_BOOST_DEFAULTS_KEY = "PineVoiceBoostEnabled"
private let VOICE_BOOST_NOTIFICATION = Notification.Name("PineVoiceBoostChangedNotification")
private let SMART_SPEED_SAMPLING_DEFAULTS_KEY = "PineSmartSpeedSamplingEnabled"
private let SMART_SPEED_SAMPLING_NOTIFICATION = Notification.Name("PineSmartSpeedSamplingChangedNotification")

public final class PineSystemVolumeModule: Module {
  private var volumeObservation: NSKeyValueObservation?
  private let smartSpeedMeter = PineSmartSpeedMeter()

  // Native iOS Speech-to-Text state (strictly mutated on main queue)
  private var speechRecognizer: SFSpeechRecognizer?
  private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
  private var recognitionTask: SFSpeechRecognitionTask?
  private var audioEngine: AVAudioEngine?
  private var silenceTimer: Timer?
  private var backgroundObserver: NSObjectProtocol?
  private var latestTranscript: String = ""
  private var isListening: Bool = false
  private var voiceSessionId: UInt64 = 0
  // Counts playback claims of the audio session (configureSpokenAudioSession, JS thread). Voice
  // search tears down on main, possibly after JS already resumed playback. A teardown that sees
  // a claim made since capture began keeps the session active instead of deactivating it under
  // the playing episode. The lock is held across each claim and each teardown decision.
  private let playbackClaimLock = NSLock()
  private var playbackSessionClaims: UInt64 = 0
  private var claimsAtCaptureStart: UInt64 = 0
  private var voiceCaptureActive: Bool = false
  private var lastSmartSpeedSamplingEnabled: Bool?

  public func definition() -> ModuleDefinition {
    Name("PineSystemVolume")

    Events(
      VOLUME_CHANGE_EVENT,
      VOICE_RESULT_EVENT,
      VOICE_STATE_EVENT,
      VOICE_ERROR_EVENT,
      SMART_SPEED_RMS_EVENT
    )

    Function("isHardwareVolumeViewSupported") { () -> Bool in
      #if targetEnvironment(simulator)
      return false
      #else
      return true
      #endif
    }

    // Voice Boost runs inside the patched expo-audio tap; without the patch JS uses its leveler.
    Function("isNativeVoiceBoostSupported") { () -> Bool in
      return PineSmartSpeedMeter.isTapPatchAvailable
    }

    Function("isNativeSmartSpeedMeterSupported") { () -> Bool in
      return PineSmartSpeedMeter.isTapPatchAvailable
    }

    Function("isVoiceRecognitionSupported") { () -> Bool in
      guard let recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer() else {
        return false
      }
      return recognizer.supportsOnDeviceRecognition
    }

    Function("configureSpokenAudioSession") { () -> Bool in
      return self.claimSessionForPlayback()
    }

    Function("deactivateAudioSession") { () -> Bool in
      return self.deactivatePlaybackSession()
    }

    // expo-video manages its own session; it only records that playback is about to start.
    Function("notePlaybackSessionClaim") { () -> Bool in
      self.notePlaybackClaim()
      return true
    }

    Function("excludePodcastDatabaseFromICloudBackup") { () -> Bool in
      let fm = FileManager.default
      guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first else {
        return false
      }
      let sqliteDir = docs.appendingPathComponent("SQLite", isDirectory: true)
      var markedAny = false
      for name in ["pine_podcasts.db", "pine_podcasts.db-wal", "pine_podcasts.db-shm", "pine_podcasts.db-journal"] {
        var fileUrl = sqliteDir.appendingPathComponent(name, isDirectory: false)
        if fm.fileExists(atPath: fileUrl.path) {
          var values = URLResourceValues()
          values.isExcludedFromBackup = true
          if (try? fileUrl.setResourceValues(values)) != nil {
            markedAny = true
          }
        }
      }
      return markedAny
    }

    Function("setVoiceBoostEnabled") { (enabled: Bool) -> Bool in
      UserDefaults.standard.set(enabled, forKey: VOICE_BOOST_DEFAULTS_KEY)
      NotificationCenter.default.post(
        name: VOICE_BOOST_NOTIFICATION,
        object: nil,
        userInfo: ["enabled": enabled]
      )
      return true
    }

    Function("setVoiceBoostActive") { (_ active: Bool) -> Bool in
      return true
    }

    Function("setSmartSpeedSamplingEnabled") { (enabled: Bool) -> Bool in
      self.playbackClaimLock.lock()
      let unchanged = self.lastSmartSpeedSamplingEnabled == enabled
      if !unchanged {
        self.lastSmartSpeedSamplingEnabled = enabled
      }
      self.playbackClaimLock.unlock()
      if unchanged {
        return true
      }
      self.smartSpeedMeter.setSamplingEnabled(enabled)
      UserDefaults.standard.set(enabled, forKey: SMART_SPEED_SAMPLING_DEFAULTS_KEY)
      NotificationCenter.default.post(
        name: SMART_SPEED_SAMPLING_NOTIFICATION,
        object: nil,
        userInfo: ["enabled": enabled]
      )
      return true
    }

    Function("getSystemVolume") { () -> Double in
      return Double(AVAudioSession.sharedInstance().outputVolume)
    }

    Function("setSystemVolume") { (level: Double) in
      let clamped = Float(max(0.0, min(1.0, level)))
      DispatchQueue.main.async {
        let tempView = MPVolumeView(frame: .zero)
        if let slider = tempView.subviews.first(where: { $0 is UISlider }) as? UISlider {
          slider.setValue(clamped, animated: false)
          slider.sendActions(for: .touchUpInside)
        }
      }
    }

    AsyncFunction("startVoiceRecognition") { (promise: Promise) in
      DispatchQueue.main.async {
        self.voiceSessionId &+= 1
        let sessionId = self.voiceSessionId
        self.requestPermissionsAndStartVoice(sessionId: sessionId, promise: promise)
      }
    }

    Function("stopVoiceRecognition") { () -> Bool in
      DispatchQueue.main.async {
        self.voiceSessionId &+= 1
        self.stopVoiceRecognitionInternal(emitFinal: true)
      }
      return true
    }

    OnStartObserving(VOLUME_CHANGE_EVENT) {
      startVolumeObservation()
    }

    OnStopObserving(VOLUME_CHANGE_EVENT) {
      stopVolumeObservation()
    }

    OnStartObserving(SMART_SPEED_RMS_EVENT) {
      self.smartSpeedMeter.setLevelHandler { [weak self] rms in
        self?.sendEvent(SMART_SPEED_RMS_EVENT, ["rms": rms])
      }
    }

    OnStopObserving(SMART_SPEED_RMS_EVENT) {
      self.smartSpeedMeter.setLevelHandler(nil)
    }

    OnDestroy {
      stopVolumeObservation()
      smartSpeedMeter.stop()
      DispatchQueue.main.async {
        self.voiceSessionId &+= 1
        self.stopVoiceRecognitionInternal(emitFinal: false)
      }
    }

    View(PineSystemVolumeView.self) {
      Prop("minimumTrackTintColor") { (view: PineSystemVolumeView, color: UIColor?) in
        view.setMinimumTrackColor(color)
      }

      Prop("maximumTrackTintColor") { (view: PineSystemVolumeView, color: UIColor?) in
        view.setMaximumTrackColor(color)
      }

      Prop("thumbTintColor") { (view: PineSystemVolumeView, color: UIColor?) in
        view.setThumbColor(color)
      }
    }

    View(PineAirPlayRoutePickerView.self) {
      Prop("tint") { (view: PineAirPlayRoutePickerView, color: UIColor?) in
        view.setTint(color)
      }

      Prop("activeTint") { (view: PineAirPlayRoutePickerView, color: UIColor?) in
        view.setActiveTint(color)
      }

      Prop("prioritizeVideoDevices") { (view: PineAirPlayRoutePickerView, prioritize: Bool?) in
        view.setPrioritizeVideoDevices(prioritize ?? false)
      }
    }
  }

  // Note: .allowAirPlay / .allowBluetoothA2DP are illegal on .playback and cause OSStatus -50;
  // .playback enables AirPlay & Bluetooth A2DP automatically with options: [].
  @discardableResult
  private func applySpokenPlaybackSession() -> Bool {
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playback, mode: .spokenAudio, options: [])
      try session.setActive(true)
      return true
    } catch {
      return false
    }
  }

  private func claimSessionForPlayback() -> Bool {
    playbackClaimLock.lock()
    defer { playbackClaimLock.unlock() }
    playbackSessionClaims &+= 1
    return applySpokenPlaybackSession()
  }

  private func notePlaybackClaim() {
    playbackClaimLock.lock()
    playbackSessionClaims &+= 1
    playbackClaimLock.unlock()
  }

  private func markCaptureStart() {
    playbackClaimLock.lock()
    claimsAtCaptureStart = playbackSessionClaims
    voiceCaptureActive = true
    playbackClaimLock.unlock()
  }

  /// Deactivates the shared AVAudioSession after extended idle pause or stopAndClear so iOS
  /// can suspend the app overnight and let interrupted apps resume. Skips if voice search is
  /// actively capturing microphone audio.
  private func deactivatePlaybackSession() -> Bool {
    playbackClaimLock.lock()
    defer { playbackClaimLock.unlock() }
    guard !voiceCaptureActive else {
      return false
    }
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setActive(false, options: .notifyOthersOnDeactivation)
      return true
    } catch {
      return false
    }
  }

  /// Restores the spoken-audio category without activating it, then hands audio focus back so
  /// another app that voice search ducked or interrupted can resume. If playback claimed the
  /// session since capture began (JS resumed the episode), the session stays active instead.
  private func releaseVoiceCaptureSession() {
    playbackClaimLock.lock()
    defer { playbackClaimLock.unlock() }
    voiceCaptureActive = false
    if playbackSessionClaims != claimsAtCaptureStart {
      _ = applySpokenPlaybackSession()
      return
    }
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, mode: .spokenAudio, options: [])
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func requestPermissionsAndStartVoice(sessionId: UInt64, promise: Promise) {
    SFSpeechRecognizer.requestAuthorization { [weak self] authStatus in
      DispatchQueue.main.async {
        guard let self else {
          promise.resolve(["started": false, "denied": false, "error": "Module released"])
          return
        }
        guard self.voiceSessionId == sessionId else {
          promise.resolve(["started": false, "denied": false])
          return
        }
        guard authStatus == .authorized else {
          let msg = "Speech recognition permission is required for voice search. Enable it in iOS Settings > Spruce."
          promise.resolve(["started": false, "denied": true, "error": msg])
          return
        }

        let handleMicPermission: (Bool) -> Void = { [weak self] granted in
          DispatchQueue.main.async {
            guard let self else {
              promise.resolve(["started": false, "denied": false, "error": "Module released"])
              return
            }
            guard self.voiceSessionId == sessionId else {
              promise.resolve(["started": false, "denied": false])
              return
            }
            guard granted else {
              let msg = "Microphone permission is required for voice search. Enable it in iOS Settings > Spruce."
              promise.resolve(["started": false, "denied": true, "error": msg])
              return
            }
            let err = self.beginSpeechCaptureOnMain(sessionId: sessionId)
            if let err {
              promise.resolve(["started": false, "denied": false, "error": err])
            } else {
              promise.resolve(["started": true, "denied": false])
            }
          }
        }

        if #available(iOS 17.0, *) {
          AVAudioApplication.requestRecordPermission(completionHandler: handleMicPermission)
        } else {
          AVAudioSession.sharedInstance().requestRecordPermission(handleMicPermission)
        }
      }
    }
  }

  private func beginSpeechCaptureOnMain(sessionId: UInt64) -> String? {
    stopVoiceRecognitionInternal(emitFinal: false)

    guard let recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer() else {
      return "Speech recognition is not available for this language."
    }
    guard recognizer.isAvailable else {
      return "Speech recognition is temporarily unavailable."
    }
    guard recognizer.supportsOnDeviceRecognition else {
      return "On-device voice search is unavailable on this device/locale."
    }

    markCaptureStart()
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(
        .playAndRecord,
        mode: .measurement,
        options: [.duckOthers, .defaultToSpeaker, .allowBluetoothHFP]
      )
      try session.setActive(true, options: .notifyOthersOnDeactivation)
    } catch {
      releaseVoiceCaptureSession()
      return "Unable to activate microphone: \(error.localizedDescription)"
    }

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    request.requiresOnDeviceRecognition = true

    let engine = AVAudioEngine()
    let inputNode = engine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      releaseVoiceCaptureSession()
      return "No active microphone input found."
    }

    inputNode.removeTap(onBus: 0)
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
      request.append(buffer)
    }

    engine.prepare()
    do {
      try engine.start()
    } catch {
      inputNode.removeTap(onBus: 0)
      releaseVoiceCaptureSession()
      return "Could not start audio capture: \(error.localizedDescription)"
    }

    self.speechRecognizer = recognizer
    self.recognitionRequest = request
    self.audioEngine = engine
    self.latestTranscript = ""
    self.isListening = true
    if let existing = self.backgroundObserver {
      NotificationCenter.default.removeObserver(existing)
    }
    self.backgroundObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self, self.isListening else { return }
      self.voiceSessionId &+= 1
      self.stopVoiceRecognitionInternal(emitFinal: false)
    }
    self.sendEvent(VOICE_STATE_EVENT, ["listening": true])
    // Auto-close microphone if user stays silent so AVAudioEngine never stays open indefinitely
    self.armSilenceAutoStop(timeout: 9.0, sessionId: sessionId)

    self.recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self, self.isListening, self.voiceSessionId == sessionId else { return }
        if let result {
          let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
          if !text.isEmpty {
            self.latestTranscript = text
            self.sendEvent(VOICE_RESULT_EVENT, ["text": text, "isFinal": result.isFinal])
            self.armSilenceAutoStop(timeout: 1.85, sessionId: sessionId)
          }
          if result.isFinal {
            self.stopVoiceRecognitionInternal(emitFinal: false)
            return
          }
        }
        if let error {
          let nsErr = error as NSError
          // Ignore normal cancellation errors when user taps stop or silence timer fires
          let isCancel = nsErr.domain == "kAFAssistantErrorDomain" && (nsErr.code == 216 || nsErr.code == 209 || nsErr.code == 1110)
          if !isCancel && self.latestTranscript.isEmpty {
            self.sendEvent(VOICE_ERROR_EVENT, ["message": error.localizedDescription, "denied": false])
          }
          self.stopVoiceRecognitionInternal(emitFinal: !self.latestTranscript.isEmpty)
        }
      }
    }

    return nil
  }

  private func armSilenceAutoStop(timeout: TimeInterval = 1.85, sessionId: UInt64) {
    silenceTimer?.invalidate()
    silenceTimer = Timer.scheduledTimer(withTimeInterval: timeout, repeats: false) { [weak self] _ in
      guard let self, self.voiceSessionId == sessionId else { return }
      self.stopVoiceRecognitionInternal(emitFinal: true)
    }
  }

  private func stopVoiceRecognitionInternal(emitFinal: Bool) {
    silenceTimer?.invalidate()
    silenceTimer = nil
    if let observer = backgroundObserver {
      NotificationCenter.default.removeObserver(observer)
      backgroundObserver = nil
    }

    let finalText = latestTranscript
    let wasListening = isListening
    isListening = false
    latestTranscript = ""

    if let engine = audioEngine {
      if engine.isRunning {
        engine.stop()
      }
      engine.inputNode.removeTap(onBus: 0)
      audioEngine = nil
    }

    recognitionRequest?.endAudio()
    recognitionRequest = nil

    recognitionTask?.cancel()
    recognitionTask = nil
    speechRecognizer = nil

    if wasListening {
      releaseVoiceCaptureSession()
      if emitFinal && !finalText.isEmpty {
        sendEvent(VOICE_RESULT_EVENT, ["text": finalText, "isFinal": true])
      }
      sendEvent(VOICE_STATE_EVENT, ["listening": false])
    }
  }

  private func startVolumeObservation() {
    stopVolumeObservation()
    let session = AVAudioSession.sharedInstance()
    volumeObservation = session.observe(\.outputVolume, options: [.new]) { [weak self] audioSession, _ in
      let volume = Double(audioSession.outputVolume)
      self?.sendEvent(VOLUME_CHANGE_EVENT, ["volume": volume])
    }
  }

  private func stopVolumeObservation() {
    volumeObservation?.invalidate()
    volumeObservation = nil
  }
}

public final class PineSystemVolumeView: ExpoView {
  private let volumeView = MPVolumeView(frame: .zero)
  private var minimumTrackColor: UIColor = UIColor(red: 0.204, green: 0.780, blue: 0.349, alpha: 1.0)
  private var maximumTrackColor: UIColor = UIColor(red: 0.216, green: 0.231, blue: 0.216, alpha: 1.0)
  private var thumbColor: UIColor = .white
  private var cachedThumbImage: UIImage?

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    clipsToBounds = false
    volumeView.backgroundColor = .clear
    volumeView.showsVolumeSlider = true
    volumeView.tintColor = minimumTrackColor
    cachedThumbImage = Self.makeCircularThumbImage(diameter: 18, color: thumbColor)
    addSubview(volumeView)
    applyStyling()
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds.width > 0, bounds.height > 0 else { return }

    volumeView.frame = bounds
    volumeView.layoutIfNeeded()

    for subview in volumeView.subviews where subview is UIButton {
      subview.isHidden = true
      subview.frame = .zero
    }

    if let slider = volumeSlider() {
      let sliderHeight = min(bounds.height, max(slider.intrinsicContentSize.height, 28))
      slider.frame = CGRect(
        x: 0,
        y: (bounds.height - sliderHeight) / 2.0,
        width: bounds.width,
        height: sliderHeight
      )
    }

    applyStyling()
  }

  func setMinimumTrackColor(_ color: UIColor?) {
    minimumTrackColor = color ?? UIColor(red: 0.204, green: 0.780, blue: 0.349, alpha: 1.0)
    applyStyling()
  }

  func setMaximumTrackColor(_ color: UIColor?) {
    maximumTrackColor = color ?? UIColor(red: 0.216, green: 0.231, blue: 0.216, alpha: 1.0)
    applyStyling()
  }

  func setThumbColor(_ color: UIColor?) {
    thumbColor = color ?? .white
    cachedThumbImage = Self.makeCircularThumbImage(diameter: 18, color: thumbColor)
    applyStyling()
  }

  private func volumeSlider() -> UISlider? {
    return volumeView.subviews.first(where: { $0 is UISlider }) as? UISlider
  }

  private func applyStyling() {
    volumeView.tintColor = minimumTrackColor
    if let thumb = cachedThumbImage {
      volumeView.setVolumeThumbImage(thumb, for: .normal)
      volumeView.setVolumeThumbImage(thumb, for: .highlighted)
    }
    if let slider = volumeSlider() {
      slider.minimumTrackTintColor = minimumTrackColor
      slider.maximumTrackTintColor = maximumTrackColor
      slider.thumbTintColor = thumbColor
    }
  }

  private static func makeCircularThumbImage(diameter: CGFloat, color: UIColor) -> UIImage {
    let padding: CGFloat = 2
    let size = CGSize(width: diameter + padding * 2, height: diameter + padding * 2)
    let renderer = UIGraphicsImageRenderer(size: size)
    return renderer.image { ctx in
      let rect = CGRect(x: padding, y: padding, width: diameter, height: diameter)
      ctx.cgContext.setShadow(
        offset: CGSize(width: 0, height: 1),
        blur: 2.0,
        color: UIColor.black.withAlphaComponent(0.35).cgColor
      )
      ctx.cgContext.setFillColor(color.cgColor)
      ctx.cgContext.fillEllipse(in: rect)
    }
  }
}

public final class PineAirPlayRoutePickerView: ExpoView {
  private let routePickerView = AVRoutePickerView()

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    routePickerView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    routePickerView.prioritizesVideoDevices = false
    addSubview(routePickerView)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    routePickerView.frame = bounds
  }

  func setTint(_ color: UIColor?) {
    routePickerView.tintColor = color
  }

  func setActiveTint(_ color: UIColor?) {
    routePickerView.activeTintColor = color
  }

  func setPrioritizeVideoDevices(_ prioritize: Bool) {
    routePickerView.prioritizesVideoDevices = prioritize
  }
}
