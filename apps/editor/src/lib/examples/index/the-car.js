setcpm(172/4)

let drums = stack(
  s("bd*2"),
  s("[- - - lt]"),
  s("<- mt>*2")
)
  .bank("tr808")
  .dist(2)
  .sometimes(x => x.stretch(0.9))

let hats = s("pink*8")
  .dec(0.1)
  .att(0.02)
  .dist(2)
  .postgain(0.2)

let syn = n("0!7 7".slow(2))
  .s("saw")
  .scale("g1:major")

$: stack(hats, drums, syn)
  .room(0.8)
  .compressor("-20:20:10:.002:.02")
  .dist(4)
  .every(8, x => x.hush())

let q = previous().scale(sine.slow(8))

let $s = voronoi(1)
  .move("4 16")
  .scale(q)
  .colorama(
    tri
      .segment(8)
      .slow(16)
  )

let $p = $s
  .stutter(15)
  .layer($s.mask(
    text("r e p i")
      .font('webdings')
      .scale("2 4")
      .peek()
  ))
  .layer(
    $s
      .mask(shape(4).scale("<0.4 .9>/2"))
      .stutter(30)
      .colorama(tri.slow(9))
      .degrade()
  )

let $i = $p.sometimes(x => x.blend(previous($i), 0.4))

$: $i.add(previous()
  .stutter(16)
  .mult(
    sine2
      .slow(12.5)
      .mul(0.4)
  ))
