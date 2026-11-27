import assert from 'node:assert/strict'
import test from 'node:test'
import { isPlayableUrl } from './playableUrl.ts'

test('accepts valid direct audio URLs and local file URLs', () => {
  assert.equal(
    isPlayableUrl('http://car-bj.kuwo.cn/d332103a5ed2ef449be467e76629e1d7/6b091e9d/lx/resource/n3/86/88/3145621292.mp3'),
    true
  )
  assert.equal(
    isPlayableUrl('https://aqqmusic.tc.qq.com/M500001NCeCb2zQaQD.mp3?guid=114514&vkey=abc'),
    true
  )
  assert.equal(isPlayableUrl('file:///Users/songsong/Music/demo.mp3'), true)
})

test('rejects bare CDN roots, error placeholders, and non-audio api.php resolver endpoints', () => {
  assert.equal(isPlayableUrl('https://aqqmusic.tc.qq.com/'), false)
  assert.equal(isPlayableUrl('error'), false)
  assert.equal(
    isPlayableUrl(
      'https://music-api.gdstudio.xyz/api.php?use_xbridge3=true&loader_name=forest&need_sec_link=1&sec_link_scene=im&theme=light&types=url&source=kuwo&id=450897&br=320'
    ),
    false
  )
})
