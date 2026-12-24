'use strict';

const { question, topics } = require('./line-member-faq');

// Only explicitly whitelisted actions can be posted. No personal data in postbacks.
const PREFIX = 'yqt:v1:';
const keywords = {
  faq: ['常見問題', '問答', 'faq'],
  menu: ['選單', '主選單', '功能選單', '會員服務', '服務選單', '幫助', 'menu'],
  bind: ['綁定會員', '會員綁定', '綁定通知', '綁定', '重新取得連結'],
  status: ['綁定狀態', '查詢綁定', '通知設定', '查詢綁定狀態'],
  prices: ['價目表', '服務價目', '服務項目', '價格', '收費'],
  store: ['門市資訊', '店家資訊', '營業時間', '地址', '交通', '電話', '聯絡門市'],
  book: ['預約', '我要預約', '線上預約'],
  history: ['我的預約', '查詢預約', '預約查詢', '改期', '取消預約', '修改預約']
};
const postbacks = new Set([...Object.keys(keywords), ...Object.keys(topics).map(k => 'faq_' + k)]);
const commands = new Map(Object.entries(keywords).flatMap(([key, words]) => words.map(w => [w, key])));
function command(event) {
  if (event.source?.type !== 'user' || !event.source.userId || !event.replyToken || event.mode === 'standby') return;
  if (event.type === 'postback') {
    const data = event.postback?.data;
    if (typeof data === 'string' && data.startsWith(PREFIX)) {
      const key = data.slice(PREFIX.length);
      if (postbacks.has(key)) return key;
    }
  }
  if (event.type === 'message' && event.message?.type === 'text') {
    const input = String(event.message.text || '');
    return commands.get(input.trim().toLowerCase()) || question(input);
  }
}

const purple = '#514078';
const ink = '#332951';
const muted = '#625B72';
const label = (text, size = 'sm', color = muted, weight = 'regular') =>
  ({ type: 'text', text, wrap: true, size, color, weight });
const post = (label, key) => ({ type: 'postback', label, data: PREFIX + key });
const link = (label, uri) => ({ type: 'uri', label, uri });
const button = (action, primary) => ({
  type: 'button', height: 'sm', action, style: primary ? 'primary' : 'link', color: purple
});
const row = (...actions) => ({
  type: 'box', layout: 'horizontal', spacing: 'sm',
  contents: actions.map(a => button(a, false))
});
const back = post('回主選單', 'menu');
const bind = post('綁定會員', 'bind');
const status = post('綁定狀態', 'status');
const store = post('門市資訊', 'store');

function bubble(title, content, actions) {
  return {
    type: 'bubble',
    header: { type: 'box', layout: 'vertical', backgroundColor: '#F6F2EA', spacing: 'sm',
      contents: [label('元氣堂   ·   傳統整復推拿', 'xs', purple, 'bold'), label(title, 'xl', ink, 'bold')] },
    body: { type: 'box', layout: 'vertical', spacing: 'md', contents: content },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: actions }
  };
}

function createMemberMenu({ home, bookings, phone }) {
  const book = link('線上預約', home);
  const history = link('我的預約', bookings);
  const call = link('致電門市', 'tel:' + phone.replace(/[^0-9+]/g, ''));
  function card(title, text, actions, alt = title + '｜' + text) {
    return { type: 'flex', altText: alt, contents: bubble(title, [label(text, 'md')], actions) };
  }
  function menu(bound, welcome = false) {
    const title = welcome ? (bound ? '歡迎回來' : '歡迎加入元氣堂') : '會員服務';
    const intro = bound ? '已綁定會員，可直接預約或查看預約紀錄。' : '綁定會員後，可在 LINE 收到預約通知。未綁定也能線上預約。';
    return card(title, intro + '\n下次輸入「選單」即可再開啟。',
      [button(bound ? book : bind, true), row(bound ? status : book, history),
        row(post('價目表', 'prices'), store), row(bound ? call : status, post('常見問題', 'faq'))],
      title + '｜輸入「選單」查看服務，也可輸入「綁定會員」、「預約」、「我的預約」、「價目表」或「門市資訊」。');
  }
  function handoff(url) {
    return card('綁定預約通知', '請在 10 分鐘內登入元氣堂，確認是本人的會員帳號後再同意綁定。專屬連結請勿轉傳。', [
      button(link('登入並確認綁定', url), true), row(post('重新取得連結', 'bind'), back)
    ], '元氣堂會員綁定｜專屬連結 10 分鐘內有效，請用手機開啟。逾時請輸入「綁定會員」。');
  }
  function binding(info, completed = false) {
    if (!info) return card('尚未綁定', '點選下方按鈕取得個人專屬連結，再登入會員完成確認。', [button(bind, true), row(book, back)]);
    const detail = info.notifyEnabled === false ? '您的預約通知目前已關閉。' : '已開啟預約通知，無須再填 LINE ID。';
    return card(completed ? '已完成會員綁定' : '已綁定會員', detail + '\n如要調整通知或解除綁定，請登入「我的預約」。',
      [button(history, true), row(book, back)]);
  }
  function info(key) {
    if (key === 'store') {
      const address = '高雄市路竹區中和街107號';
      const map = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(address);
      return card('門市資訊', address + ' 1 樓\n預約專線 ' + phone + '\n可預約開始時間 10:00–22:00，依當日師傅班表及空床開放。',
        [button(link('開啟地圖', map), true), row(call, book), row(back)]);
    }
    if (key === 'book') return card('線上預約', '登入會員，選擇服務與時段。送出後請留意店家確認。', [button(book, true), row(history, back)]);
    return card('查看或調整預約', '請登入「我的預約」查看可用操作。若無法修改，請致電門市。這則訊息不會更動或取消您的預約。',
      [button(history, true), row(call, back)]);
  }
  function guide(key) {
    if (key === 'staff_help') {
      return card('這題請店員幫忙確認', '您可以直接把問題留在這裡，不用再換個說法問一次。若想馬上確認，請點下方按鈕打給門市。', [button(call, true), row(store, back)]);
    }
    const [title, prompt] = {
      test_ack: ['有收到！', '這裡是元氣堂的自動小幫手。您可以直接問我「腳底按摩多少錢？」或「怎麼綁定會員？」也可以點下面的按鈕試試看。'],
      intro: ['您好，我是元氣堂的自動小幫手', '想看服務價格、預約或綁定會員嗎？可以直接打字問我。空位和臨時安排請向店員確認。'],
      clarify: ['這題我還不太確定', '您是想問空位、查價格，還是找店員呢？如果都不是，可以直接在這裡留言。急著確認的話，請打給門市。']
    }[key];
    return card(title, prompt, [
      row(post('詢問空位', 'faq_vacancy'), post('查價目表', 'prices')),
      row(book, bind), row(post('常見問題', 'faq'), call)
    ]);
  }
  function faqHome() {
    const sections = [
      ['預約與時間', [['怎麼預約', 'book'], ['詢問空位', 'vacancy'], ['指定師傅', 'therapist'], ['多人同行', 'group'], ['如何改期', 'change'], ['取消預約', 'cancel']]],
      ['會員與通知', [['加入會員', 'register'], ['舊會員', 'legacy'], ['忘記密碼', 'password'], ['綁定教學', 'bind'], ['沒收到通知', 'notices'], ['調整通知', 'preferences']]],
      ['優惠與到店', [['使用優惠券', 'coupon'], ['優惠活動', 'promotion'], ['預約時間', 'hours'], ['停車資訊', 'parking'], ['付款方式', 'payment'], ['聯絡店員', 'human']]]
    ];
    const contents = sections.map(([title, entries]) => {
      const actions = entries.map(([label, key]) => post(label, 'faq_' + key));
      return bubble(title, [label('點選想問的問題，左右滑動看其他分類。')],
        [row(...actions.slice(0,2)), row(...actions.slice(2,4)), row(...actions.slice(4,6)), row(back)]);
    });
    return {type:'flex', altText:'元氣堂常見問題｜預約、會員綁定、優惠與到店資訊', contents:{type:'carousel',contents}};
  }
  function answer(key) {
    const [title, text, action] = topics[key];
    const primary = {book, history, bind, status, call, store}[action];
    return card(title, text, [button(primary, true), row(primary === call ? store : call, back)]);
  }
  function prices(services) {
    const pages = [];
    for (let start = 0; start < services.length; start += 5) {
      const rows = services.slice(start, start + 5).map(s => ({
        type: 'box', layout: 'vertical', spacing: 'xs', contents: [
          label(s.name, 'sm', ink, 'bold'),
          label(s.prices.map(p => p.l + ' ' + p.p.toLocaleString('en-US') + ' 元').join('  ／  '))
        ]
      }));
      const multi = services.length > 5;
      const title = multi ? '服務價目   ' + (pages.length + 1) + ' / ' + Math.ceil(services.length / 5) : '相關服務價目';
      const note = (multi ? '左右滑動查看其他項目。' : '') + '價格以預約頁為準。';
      pages.push(bubble(title, [...rows, label(note, 'xs')], [button(book, true), row(post('完整價目表','prices'), back)]));
    }
    if (pages.length === 1) return { type:'flex', altText:'元氣堂｜相關服務價目，點開查看時間與費用', contents:pages[0] };
    return { type: 'flex', altText: '元氣堂｜服務價目表，左右滑動查看所有項目', contents: { type: 'carousel', contents: pages } };
  }
  function unavailable(key) {
    const feature = key === 'prices' ? '價目表' : '會員綁定';
    return card(feature + '暫時無法使用', '請稍後再試，或直接致電門市。', [button(post('再試一次', key), true), row(call, back)]);
  }
  return { guide, menu, handoff, binding, info, prices, unavailable, faqHome, answer };
}

module.exports = { command, createMemberMenu };
