import Cocoa

// Renders one icon layer SVG to a square PNG at the requested pixel size,
// preserving alpha. Used by tools/generate-icon-composer.mjs to turn a
// `data-layer` group from build/icon.svg into an Icon Composer asset.

let args = CommandLine.arguments
guard args.count == 4, let size = Int(args[3]), size > 0 else {
    FileHandle.standardError.write(Data("usage: render-icon-layer.swift <input.svg> <output.png> <size>\n".utf8))
    exit(2)
}

let input = URL(fileURLWithPath: args[1])
let output = URL(fileURLWithPath: args[2])

guard let data = try? Data(contentsOf: input),
      let image = NSImage(data: data)
else {
    FileHandle.standardError.write(Data("Could not parse \(input.path)\n".utf8))
    exit(1)
}

guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: size,
    pixelsHigh: size,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
) else {
    exit(1)
}

rep.size = NSSize(width: size, height: size)

NSGraphicsContext.saveGraphicsState()
if let context = NSGraphicsContext(bitmapImageRep: rep) {
    NSGraphicsContext.current = context
    image.draw(
        in: NSRect(x: 0, y: 0, width: size, height: size),
        from: NSRect(x: 0, y: 0, width: image.size.width, height: image.size.height),
        operation: .sourceOver,
        fraction: 1.0
    )
}

NSGraphicsContext.restoreGraphicsState()

guard let png = rep.representation(using: .png, properties: [:]) else {
    exit(1)
}

try png.write(to: output)
