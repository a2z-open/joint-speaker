// Makes public/awake.mp4: two seconds of a black 16x16 picture with a silent
// sound track. Guest pages on plain http can't ask the browser to keep the
// screen on, so they play this clip on a loop instead (a playing video keeps
// a phone's screen from locking). Run from the repository root:
//   swift scripts/make-awake-clip.swift public/awake.mp4

import AVFoundation
import CoreVideo

let path = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "public/awake.mp4"
let url = URL(fileURLWithPath: path)
try? FileManager.default.removeItem(at: url)

let size = 16
let fps: Int32 = 2
let seconds = 2
let rate = 44100

let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
let video = AVAssetWriterInput(
  mediaType: .video,
  outputSettings: [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: size,
    AVVideoHeightKey: size,
    AVVideoCompressionPropertiesKey: [
      AVVideoAverageBitRateKey: 8000,
      AVVideoProfileLevelKey: AVVideoProfileLevelH264BaselineAutoLevel,
      AVVideoMaxKeyFrameIntervalKey: Int(fps) * seconds,
    ],
  ])
video.expectsMediaDataInRealTime = false
let pixels = AVAssetWriterInputPixelBufferAdaptor(
  assetWriterInput: video,
  sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferWidthKey as String: size,
    kCVPixelBufferHeightKey as String: size,
  ])
let audio = AVAssetWriterInput(
  mediaType: .audio,
  outputSettings: [
    AVFormatIDKey: kAudioFormatMPEG4AAC,
    AVSampleRateKey: rate,
    AVNumberOfChannelsKey: 1,
    AVEncoderBitRateKey: 24000,
  ])
audio.expectsMediaDataInRealTime = false
writer.add(video)
writer.add(audio)
guard writer.startWriting() else { fatalError("can't write: \(String(describing: writer.error))") }
writer.startSession(atSourceTime: .zero)

// The picture: black frames.
for i in 0..<(Int(fps) * seconds) {
  while !video.isReadyForMoreMediaData { usleep(1000) }
  var buffer: CVPixelBuffer?
  CVPixelBufferCreate(nil, size, size, kCVPixelFormatType_32BGRA, nil, &buffer)
  guard let buffer else { fatalError("no pixel buffer") }
  CVPixelBufferLockBaseAddress(buffer, [])
  memset(CVPixelBufferGetBaseAddress(buffer), 0, CVPixelBufferGetDataSize(buffer))
  CVPixelBufferUnlockBaseAddress(buffer, [])
  pixels.append(buffer, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: fps))
}
video.markAsFinished()

// The sound: silence, in blocks of 1024 frames.
var format = AudioStreamBasicDescription(
  mSampleRate: Float64(rate), mFormatID: kAudioFormatLinearPCM,
  mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
  mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2, mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
var description: CMAudioFormatDescription?
CMAudioFormatDescriptionCreate(
  allocator: nil, asbd: &format, layoutSize: 0, layout: nil, magicCookieSize: 0, magicCookie: nil, extensions: nil,
  formatDescriptionOut: &description)
let block = 1024
var frame = 0
while frame < rate * seconds {
  let n = min(block, rate * seconds - frame)
  var data: CMBlockBuffer?
  CMBlockBufferCreateWithMemoryBlock(
    allocator: nil, memoryBlock: nil, blockLength: n * 2, blockAllocator: nil, customBlockSource: nil, offsetToData: 0,
    dataLength: n * 2, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &data)
  CMBlockBufferFillDataBytes(with: 0, blockBuffer: data!, offsetIntoDestination: 0, dataLength: n * 2)
  var sample: CMSampleBuffer?
  CMAudioSampleBufferCreateReadyWithPacketDescriptions(
    allocator: nil, dataBuffer: data!, formatDescription: description!, sampleCount: n,
    presentationTimeStamp: CMTime(value: CMTimeValue(frame), timescale: CMTimeScale(rate)), packetDescriptions: nil,
    sampleBufferOut: &sample)
  while !audio.isReadyForMoreMediaData { usleep(1000) }
  audio.append(sample!)
  frame += n
}
audio.markAsFinished()

let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
guard writer.status == .completed else { fatalError("failed: \(String(describing: writer.error))") }
let bytes = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int) ?? 0
print("wrote \(path), \(bytes) bytes")
