const zh = navigator.language.startsWith('zh')
const t = (cn, en) => zh ? cn : en
document.documentElement.lang = zh ? 'zh' : 'en'
const $ = selector => document.querySelector(selector)
const notice = $('#notice')
const rss = $('#rss')
const player = $('audio')
const preview = '<rss><channel><title>Radio</title><item><title>Studio session</title><enclosure url="/episode.mp3"/></item></channel></rss>'
$('#empty strong').textContent = t('收听你的第一期节目', 'Make a listening list')
$('#empty p').textContent = t('从播客网站复制 RSS 地址，订阅后选择想离线听的单集。', 'Copy an RSS link from a podcast website, add the feed, then download an episode for later.')
const state = await egg.storage.get('inbox') || { feeds: [], episodes: [] }
rss.placeholder = t('粘贴公开播客的 RSS 地址', 'Paste a public podcast RSS URL')
$('h1').textContent = t('播客收件箱', 'Podcast inbox')
$('#subscribe').textContent = t('订阅 / 刷新', 'Add / refresh')
notice.textContent = t('订阅和下载需授权 Node。已下载的单集可以离线播放。', 'Allow Node to subscribe or download. Saved episodes play offline.')
rss.value = state.feeds[0] || ''

function show(message, error = false) {
  notice.textContent = message
  notice.classList.toggle('error', error)
}

function render() {
  const list = $('ol')
  list.replaceChildren()
  $('#empty').hidden = state.episodes.length > 0
  $('#total').textContent = state.episodes.length + t(' 集', ' episodes')
  for (const item of state.episodes) {
    const row = document.createElement('li')
    const info = document.createElement('div')
    const name = document.createElement('small')
    const title = document.createElement('b')
    const action = document.createElement('button')
    name.textContent = item.channel + '  /  ' + new URL(item.url).hostname
    title.textContent = item.title
    title.title = item.title
    action.textContent = item.file ? t('播放', 'Play') : t('下载', 'Download')
    action.classList.toggle('ready', !!item.file)
    action.onclick = () => interact(action, async () => {
      if (!item.file) {
        show(t('正在下载…', 'Downloading…'))
        const file = await egg.backend.call('download', item.url, 'demo.mp3')
        item.file = file
        await egg.storage.set('inbox', state)
        render()
        show(t('已下载，可以离线播放。', 'Ready for offline playback.'))
        return
      }
      $('#playing').textContent = item.title
      $('footer').hidden = false
      player.src = 'data/backend/' + encodeURIComponent(item.file)
      await player.play()
      show(t('正在播放本地音频', 'Playing from this device'))
    })
    info.append(name, title)
    row.append(info, action)
    list.append(row)
  }
}

async function interact(button, run) {
  if (button.disabled) return
  button.disabled = true
  try { await run() }
  catch (error) {
    const denied = error.message.includes('permission denied')
    show(denied ? t('未授权。仍可收听已下载的单集。', 'Access denied. Saved episodes remain available.') : error.message, true)
  } finally { button.disabled = false }
}

$('form').onsubmit = event => {
  event.preventDefault()
  void interact($('#subscribe'), async () => {
    const url = new URL(rss.value).href
    show(t('正在读取订阅…', 'Fetching feed…'))
    const xml = await egg.backend.call('subscribe', url, preview)
    const doc = new DOMParser().parseFromString(xml, 'application/xml')
    const channel = doc.querySelector('channel > title')?.textContent.trim().slice(0, 100) || new URL(url).hostname
    const episodes = new Map(state.episodes.map(item => [item.url, item]))
    let found = 0
    for (const item of doc.querySelectorAll('channel > item')) {
      const raw = item.querySelector('enclosure')?.getAttribute('url')
      if (!raw || raw.length > 2048 || !URL.canParse(raw, url)) continue
      const audio = new URL(raw, url)
      if (!['https:', 'http:'].includes(audio.protocol) || audio.username || audio.password) continue
      found++
      if (!episodes.has(audio.href)) {
        const title = item.querySelector('title')?.textContent.trim().slice(0, 200) || channel
        episodes.set(audio.href, { title, channel, url: audio.href })
      }
      if (found >= 30) break
    }
    if (!found) throw new Error(t('没有找到 RSS 音频。', 'No RSS episodes found.'))
    state.feeds = [url, ...state.feeds.filter(feed => feed !== url)]
    state.episodes = Array.from(episodes.values())
    await egg.storage.set('inbox', state)
    render()
    show(channel + t(' · 已更新', ' · Updated'))
  })
}
render()
