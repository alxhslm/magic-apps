import Cocoa

let currentDir = FileManager.default.currentDirectoryPath
let svgPath = URL(fileURLWithPath: "\(currentDir)/apps/magimail/build/icon.svg")
let iconsetDir = URL(fileURLWithPath: "\(currentDir)/apps/magimail/build/icon.iconset")

try? FileManager.default.createDirectory(at: iconsetDir, withIntermediateDirectories: true)

guard let svgData = try? Data(contentsOf: svgPath),
      let svgImage = NSImage(data: svgData)
else {
    print("Could not parse \(svgPath.path)")
    exit(1)
}

func renderPNG(image: NSImage, size: Int, destUrl: URL) {
    let rep = NSBitmapImageRep(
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
    )!
    rep.size = NSSize(width: size, height: size)

    NSGraphicsContext.saveGraphicsState()
    let context = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = context
    let cg = context.cgContext

    // Scale the artwork so its body lands on Apple's icon grid: icon.svg's squircle
    // is inset to 448 of 512, Apple's body is 824 of 1024. See
    // `docs/shared/brand-and-icons.md#icon-pipeline` for the measurement.
    let appleBody = 824.0 / 1024.0
    let svgBody = 448.0 / 512.0
    let inset = (Double(size) * (1 - appleBody / svgBody)) / 2
    let bounds = NSRect(
        x: inset,
        y: inset,
        width: Double(size) - inset * 2,
        height: Double(size) - inset * 2
    )

    // Apple's template shadow, scaled to the size being rendered.
    let shadowScale = Double(size) / 1024.0
    cg.saveGState()
    cg.setShadow(
        offset: CGSize(width: 0, height: -10 * shadowScale),
        blur: 20 * shadowScale,
        color: NSColor(white: 0, alpha: 0.30).cgColor
    )
    cg.beginTransparencyLayer(auxiliaryInfo: nil)
    image.draw(in: bounds,
               from: NSRect(x: 0, y: 0, width: image.size.width, height: image.size.height),
               operation: .sourceOver,
               fraction: 1.0)
    cg.endTransparencyLayer()
    cg.restoreGState()

    NSGraphicsContext.restoreGraphicsState()

    if let pngData = rep.representation(using: .png, properties: [:]) {
        try? pngData.write(to: destUrl)
    }
}

let sizes: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (name, size) in sizes {
    let outUrl = iconsetDir.appendingPathComponent(name)
    renderPNG(image: svgImage, size: size, destUrl: outUrl)
}

print("Iconset generated successfully.")

/// The five Gmail category glyphs, as banner attachments. The same SF Symbols the
/// tray uses, baked once at build time.
let categoryDir = URL(fileURLWithPath: "\(currentDir)/apps/magimail/build/category-icons")
try? FileManager.default.createDirectory(at: categoryDir, withIntermediateDirectories: true)

let categories: [(name: String, symbol: String)] = [
    ("primary", "tray"),
    ("social", "person.2"),
    ("promotions", "tag"),
    ("updates", "info.circle"),
    ("forums", "bubble.left.and.bubble.right"),
]

for category in categories {
    let config = NSImage.SymbolConfiguration(pointSize: 34, weight: .regular)
        .applying(.init(hierarchicalColor: NSColor(white: 0.45, alpha: 1)))
    guard let symbol = NSImage(
        systemSymbolName: category.symbol,
        accessibilityDescription: category.name
    )?.withSymbolConfiguration(config) else {
        continue
    }
    symbol.isTemplate = false

    let side: CGFloat = 64
    let canvas = NSImage(size: NSSize(width: side, height: side), flipped: false) { rect in
        let size = symbol.size
        symbol.draw(in: NSRect(
            x: (rect.width - size.width) / 2,
            y: (rect.height - size.height) / 2,
            width: size.width,
            height: size.height
        ))
        return true
    }

    guard let tiff = canvas.tiffRepresentation,
          let rep = NSBitmapImageRep(data: tiff),
          let png = rep.representation(using: .png, properties: [:])
    else {
        continue
    }
    try? png.write(to: categoryDir.appendingPathComponent("\(category.name).png"))
}

print("Category icons generated successfully.")
