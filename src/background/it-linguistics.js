/**
 * @fileoverview IctuSubEdu v2.0 — Vietnamese Author-Intent & Tech/Storytelling Linguistics Engine (100% Free, Offline, 0ms)
 *
 * Nâng tầm chất lượng dịch thuật miễn phí cho CẢ HAI nhóm nội dung:
 * (1) Bài giảng CNTT / Lập trình / AI (YouTube & Udemy)
 * (2) Video YouTube Storytelling / Phân tích / Podcast / Chia sẻ góc nhìn
 *
 * Kiến trúc 3 tầng Zero Broken Word Order:
 * 1. Pre-Translation Semantic Rewrite (English -> Fluent Unambiguous English):
 *    - TUYỆT ĐỐI KHÔNG chèn placeholder `[[C0]]` cho tính từ/cụm danh từ trước Google Translate
 *      (vì sẽ phá hủy cây cú pháp của Google Translate, gây ngược trật tự danh-tính từ tiếng Việt).
 *    - Thay vào đó, viết lại các thành ngữ, cụm động từ, ẩn dụ (Tech + Storytelling/Podcast)
 *      sang tiếng Anh giữ nguyên từ loại và giàu ngữ nghĩa, giúp bộ dịch tự sắp xếp 100% chuẩn ngữ pháp tiếng Việt.
 * 2. Standalone Proper-Noun Protection (`[[T0]]`):
 *    - Chỉ bảo vệ các định danh riêng kỹ thuật không làm lệch trật tự bổ ngữ (`C++`, `C#`, `CI/CD`,
 *      `Node.js`, `Next.js`, `PyTorch`, `TensorFlow`, `Kubernetes`, `PostgreSQL`, `REST API`, `Docker`, `Python`, `React`...).
 * 3. Vietnamese Natural & Author-Voice Post-Polisher (`polishVietnameseItSubtitle`):
 *    - Loại bỏ dấu vết dịch máy cứng nhắc (calques) và làm mượt câu chữ theo nhịp nói tự nhiên,
 *      tối ưu cho cả đọc phụ đề lướt nhanh lẫn nghe Lồng Tiếng Việt (Voiceover).
 */

import { TRANSLATION_STYLES } from '../shared/contracts.esm.js';

/**
 * Tầng 1: Các cụm thành ngữ, cụm động từ & cách diễn đạt đặc trưng trong:
 * - Bài giảng CNTT / Lập trình / AI
 * - Video Storytelling / Podcast / Phân tích / Chia sẻ trên YouTube
 *
 * Mỗi quy tắc chuyển sang tiếng Anh tương đương ĐÚNG TỪ LOẠI để Google Translate
 * giữ nguyên 100% trật tự ngữ pháp tiếng Việt tự nhiên.
 * @type {Array<[RegExp, string]>}
 */
const PRE_TRANSLATION_SEMANTIC_REWRITES = [
  // ---------------------------------------------------------------------------
  // A. TECH / CODING / AI LECTURES
  // ---------------------------------------------------------------------------
  [/\blet(?:'s|’s| us)\s+dive\s+(?:right\s+|deep\s+)?into\b/gi, 'let us explore in detail'],
  [/\bdiving\s+(?:right\s+|deep\s+)?into\b/gi, 'exploring in depth'],
  [/\bdive\s+(?:right\s+|deep\s+)?into\b/gi, 'explore in depth'],

  [/\bwalking\s+(?:you|us|everyone)\s+through\b/gi, 'guiding you step by step through'],
  [/\bwalk\s+(?:you|us|everyone)\s+through\b/gi, 'guide you step by step through'],
  [/\bwalk\s+through\b/gi, 'go step by step through'],

  [/\blet(?:'s|’s| us)\s+break\s+(this|that|it)\s+down\b/gi, 'let us analyze $1 step by step'],
  [/\bbreaking\s+(this|that|it)\s+down\b/gi, 'analyzing $1 step by step'],
  [/\bbreak\s+(this|that|it)\s+down\b/gi, 'analyze $1 step by step'],
  [/\bbreaking\s+down\s+(how|why|what|the|this|these|each|every)\b/gi, 'explaining step by step $1'],
  [/\bbreak\s+down\s+(how|why|what|the|this|these|each|every)\b/gi, 'explain step by step $1'],

  [/\bspinning\s+up\s+(a|an|the)\b/gi, 'quickly launching $1'],
  [/\bspun\s+up\s+(a|an|the)\b/gi, 'quickly launched $1'],
  [/\bspin\s+up\s+(a|an|the)\b/gi, 'quickly launch $1'],
  [/\bspin\s+up\b/gi, 'quickly launch'],

  [/\bunder\s+the\s+hood\b/gi, 'internally'],
  [/\bright\s+out\s+of\s+the\s+box\b/gi, 'ready to use immediately without setup'],
  [/\bout\s+of\s+the\s+box\b/gi, 'ready to use immediately without setup'],
  [/\bfrom\s+scratch\b/gi, 'from the very beginning'],
  [/\bon\s+the\s+fly\b/gi, 'dynamically at runtime'],

  [/\bboilerplate\s+code\b/gi, 'repetitive template code'],
  [/\bboilerplate\b/gi, 'repetitive template code'],
  [/\bedge\s+cases\b/gi, 'special boundary cases'],
  [/\bedge\s+case\b/gi, 'special boundary case'],
  [/\btradeoffs\b/gi, 'trade-offs'],
  [/\btradeoff\b/gi, 'trade-off'],
  [/\brace\s+conditions\b/gi, 'concurrency conflict bugs'],
  [/\brace\s+condition\b/gi, 'concurrency conflict bug'],
  [/\bmemory\s+leaks\b/gi, 'memory leaks'],
  [/\bmemory\s+leak\b/gi, 'memory leak'],
  [/\btechnical\s+debt\b/gi, 'technical debt'],
  [/\bsingle\s+point\s+of\s+failure\b/gi, 'single point of failure'],
  [/\bbottlenecks\b/gi, 'performance bottlenecks'],
  [/\bbottleneck\b/gi, 'bottleneck'],

  [/\bquick\s+sanity\s+check\b/gi, 'quick verification check'],
  [/\bsanity\s+check\b/gi, 'quick verification check'],
  [/\bhands-on\b/gi, 'practical'],
  [/\brule\s+of\s+thumb\b/gi, 'practical rule of experience'],
  [/\bstate[\s-]of[\s-]the[\s-]art\b/gi, 'cutting-edge modern'],
  [/\bget\s+(?:your|our|my|their)\s+hands\s+dirty\b/gi, 'start practicing directly'],
  [/\bcutting\s+corners\b/gi, 'taking shortcuts that sacrifice quality'],
  [/\bcut\s+corners\b/gi, 'take shortcuts that sacrifice quality'],
  [/\b(?:keep|bear)\s+in\s+mind\s+that\b/gi, 'remember that'],
  [/\b(?:keep|bear)\s+in\s+mind\b/gi, 'remember'],
  [/\bin\s+a\s+nutshell\b/gi, 'to put it briefly'],
  [/\btake\s+(it|this|that)\s+with\s+a\s+grain\s+of\s+salt\b/gi, 'view $1 with healthy skepticism'],
  [/\bwith\s+a\s+grain\s+of\s+salt\b/gi, 'with healthy skepticism'],

  // Ngăn Google Translate dịch "training the model" thành "đào tạo người mẫu"
  [/\btrain(ing|ed|s)?\s+(the|a|an|this|that|our|your|my)\s+model(s)?\b/gi, 'train$1 $2 AI model$3'],

  // ---------------------------------------------------------------------------
  // B. YOUTUBE STORYTELLING / PODCAST / ANALYSIS / SHARING
  // ---------------------------------------------------------------------------
  [/\bspoiler\s+alert\b/gi, 'spoiler warning'],
  [/\bplot\s+twists\b/gi, 'unexpected story twists'],
  [/\bplot\s+twist\b/gi, 'unexpected story twist'],
  [/\bto\s+make\s+a\s+long\s+story\s+short\b/gi, 'to put it briefly'],
  [/\blong\s+story\s+short\b/gi, 'to put it briefly'],

  [/\bhere(?:'s|’s|\s+is)\s+the\s+catch\b/gi, 'here is the hidden drawback'],
  [/\bwhat(?:'s|’s|\s+is)\s+the\s+catch\b/gi, 'what is the hidden drawback'],
  [/\bhere(?:'s|’s|\s+is)\s+the\s+thing\b/gi, 'the key point is'],
  [/\bthe\s+thing\s+is\b/gi, 'the truth is'],
  [/\bit\s+turns\s+out\s+that\b/gi, 'it actually turns out that'],
  [/\bturns\s+out\b/gi, 'actually turns out'],

  [/\bwent\s+down\s+(?:a|the)\s+rabbit\s+hole\b/gi, 'got deeply absorbed in an endless topic'],
  [/\bgoing\s+down\s+(?:a|the)\s+rabbit\s+hole\b/gi, 'getting deeply absorbed in an endless topic'],
  [/\bgo\s+down\s+(?:a|the)\s+rabbit\s+hole\b/gi, 'get deeply absorbed in an endless topic'],
  [/\bdown\s+(?:a|the)\s+rabbit\s+hole\b/gi, 'deep into an endless obsession'],

  [/\bgame[\s-]changers\b/gi, 'major breakthroughs'],
  [/\bgame[\s-]changer\b/gi, 'major breakthrough'],
  [/\btaken\s+for\s+granted\b/gi, 'treated as obvious without appreciation'],
  [/\btaking\s+(it|this|that|them|everything)\s+for\s+granted\b/gi, 'treating $1 as obvious without appreciating it'],
  [/\btake\s+(it|this|that|them|everything)\s+for\s+granted\b/gi, 'treat $1 as obvious without appreciating it'],

  [/\bwrap\s+(?:my|your|our|their|his|her)\s+heads?\s+around\b/gi, 'truly grasp and understand'],
  [/\bwrapping\s+(?:my|your|our|their|his|her)\s+heads?\s+around\b/gi, 'truly grasping and understanding'],

  [/\bdoubled\s+down\s+on\b/gi, 'committed even more strongly to'],
  [/\bdoubling\s+down\s+on\b/gi, 'committing even more strongly to'],
  [/\bdoubles\s+down\s+on\b/gi, 'commits even more strongly to'],
  [/\bdouble\s+down\s+on\b/gi, 'commit even more strongly to'],

  [/\bat\s+the\s+end\s+of\s+the\s+day\b/gi, 'ultimately'],
  [/\bbear\s+with\s+me\b/gi, 'please be patient and follow along with me'],
  [/\blet(?:'s|’s| us)\s+unpack\s+(this|that|it)\b/gi, 'let us carefully analyze $1'],
  [/\bunpacking\s+(this|that|it|the)\b/gi, 'carefully analyzing $1'],
  [/\bunpack\s+(this|that|it|the)\b/gi, 'carefully analyze $1'],

  [/\bhitting\s+home\b/gi, 'resonating deeply emotionally'],
  [/\bhits\s+home\b/gi, 'resonates deeply emotionally'],
  [/\bhit\s+home\b/gi, 'resonate deeply emotionally'],

  [/\bcutting\s+to\s+the\s+chase\b/gi, 'getting straight to the main point'],
  [/\bcut\s+to\s+the\s+chase\b/gi, 'get straight to the main point'],
  [/\bsilver\s+lining\b/gi, 'bright positive side'],
  [/\belephant\s+in\s+the\s+room\b/gi, 'obvious uncomfortable issue everyone avoids mentioning'],
  [/\bsteep\s+learning\s+curve\b/gi, 'very tough initial learning process'],
  [/\blow[\s-]hanging\s+fruit\b/gi, 'easy quick gains'],
  [/\bbread\s+and\s+butter\b/gi, 'core foundation and main strength'],
  [/\bon\s+the\s+same\s+page\b/gi, 'completely aligned in agreement'],
  [/\btouching\s+base\b/gi, 'catching up briefly'],
  [/\btouched\s+base\b/gi, 'caught up briefly'],
  [/\btouch\s+base\b/gi, 'catch up briefly'],

  // Thành ngữ phân tích / podcast phổ biến khác
  [/\bno[\s-]brainer\b/gi, 'obvious easy choice'],
  [/\bfood\s+for\s+thought\b/gi, 'something worth reflecting deeply on'],
  [/\bback\s+to\s+square\s+one\b/gi, 'back to the very start'],
  [/\bbiting\s+the\s+bullet\b/gi, 'accepting the tough reality and moving forward'],
  [/\bbite\s+the\s+bullet\b/gi, 'accept the tough reality and move forward'],
  [/\bred\s+flags\b/gi, 'major warning signs'],
  [/\bred\s+flag\b/gi, 'major warning sign'],
  [/\bplaying\s+devil(?:'s|’s)\s+advocate\b/gi, 'arguing the opposite side to test the idea'],
  [/\bplay\s+devil(?:'s|’s)\s+advocate\b/gi, 'argue the opposite side to test the idea'],
  [/\breading\s+between\s+the\s+lines\b/gi, 'understanding the hidden implied meaning'],
  [/\bread\s+between\s+the\s+lines\b/gi, 'understand the hidden implied meaning'],
  [/\bhit(?:s|ting)?\s+the\s+nail\s+on\s+the\s+head\b/gi, 'point out the exact truth'],
  [/\bbreak\s+the\s+bank\b/gi, 'cost an unreasonable amount of money'],
  [/\bcall\s+it\s+a\s+day\b/gi, 'wrap up work for the day']
];

/**
 * Tầng 2: Danh sách định danh riêng chuyên ngành CNTT & AI chuẩn quốc tế (ICTU IT Glossary)
 * CHỈ chứa các tên riêng / viết tắt kỹ thuật độc lập không làm hỏng trật tự bổ ngữ
 * khi bảo vệ bằng placeholder `[[T0]]`.
 */
export const ICTU_IT_PROTECTED_TERMS = [
  'Next.js', 'Node.js', 'Vue.js', 'React', 'Angular', 'Svelte', 'TypeScript', 'JavaScript',
  'Python', 'C++', 'C#', 'Golang', 'Rust', 'Kotlin', 'Swift',
  'Docker', 'Kubernetes', 'CI/CD', 'DevOps', 'GitHub', 'GitLab', 'Git', 'Cloudflare', 'AWS',
  'API Gateway', 'REST API', 'GraphQL', 'gRPC', 'WebSocket',
  'PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'SQLite', 'SQL', 'NoSQL',
  'PyTorch', 'TensorFlow', 'Scikit-learn', 'Pandas', 'NumPy', 'Jupyter',
  'LLM', 'RAG', 'GPT',
  'Shadow DOM', 'DOM', 'HTML', 'CSS', 'JSON', 'YAML',
  'OAuth', 'JWT', 'HTTPS', 'HTTP', 'DNS', 'TCP', 'UDP', 'SSH', 'SSL', 'TLS',
  'Async/Await', 'Big O', 'SDK', 'CLI', 'IDE', 'API', 'UI/UX'
];

// Sắp xếp từ dài đến ngắn để match cụm dài trước (VD: "REST API" trước "API", "Node.js" trước "Node")
const SORTED_IT_TERMS = [...ICTU_IT_PROTECTED_TERMS].sort((a, b) => b.length - a.length);

// Tập lõi bảo vệ trong chế độ NATURAL / ACADEMIC / CASUAL (tránh làm nhiễu các từ thông thường)
const CORE_PROPER_NOUN_TECH_REGEX =
  /^(C\+\+|C#|CI\/CD|UI\/UX|API|REST API|API Gateway|GraphQL|gRPC|WebSocket|Docker|Kubernetes|GitHub|GitLab|Python|TypeScript|JavaScript|Node\.js|Next\.js|Vue\.js|React|PyTorch|TensorFlow|Scikit-learn|PostgreSQL|MySQL|MongoDB|Redis|SQLite|SQL|NoSQL|JSON|YAML|HTML|CSS|DOM|Shadow DOM|OAuth|JWT|HTTP|HTTPS|LLM|RAG|DevOps|Async\/Await|Big O)$/i;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Tạo biểu thức chính quy tôn trọng ranh giới từ đầy đủ cho tiếng Việt có dấu (Unicode `\p{L}`).
 * Tránh lỗi cố hữu của `\b` trong JavaScript vốn chỉ nhận diện ASCII `[A-Za-z0-9_]`.
 *
 * @param {string} innerPattern
 * @returns {RegExp}
 */
function viRegex(innerPattern) {
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${innerPattern})(?![\\p{L}\\p{N}_])`, 'giu');
}

/**
 * Chuẩn bị văn bản tiếng Anh trước khi gửi sang bộ dịch miễn phí:
 * 1. Viết lại thành ngữ & cụm động từ (Tech + Storytelling/Podcast) sang tiếng Anh giàu ngữ nghĩa,
 *    đúng từ loại — KHÔNG chèn `[[C0]]` gây vỡ trật tự ngữ pháp tiếng Việt.
 * 2. Bảo vệ duy nhất các định danh riêng kỹ thuật bằng placeholder `[[T0]]`.
 *
 * @param {string} text
 * @param {string} [style=TRANSLATION_STYLES.NATURAL]
 * @returns {{ preparedText: string, restoreFn: (translated: string) => string }}
 */
export function prepareSourceTextForFreeTranslation(text, style = TRANSLATION_STYLES.NATURAL) {
  let working = String(text || '').trim();
  if (!working || style === TRANSLATION_STYLES.LITERAL) {
    return {
      preparedText: working,
      restoreFn: (t) => t
    };
  }

  // Bước 1: Viết lại thành ngữ/cụm động từ (Tech + Storytelling) sang tiếng Anh đúng ngữ nghĩa & từ loại
  for (const [regex, replacement] of PRE_TRANSLATION_SEMANTIC_REWRITES) {
    working = working.replace(regex, replacement);
  }

  /** @type {Array<{ tokenRegex: RegExp, value: string }>} */
  const restorations = [];
  let tokenCounter = 0;

  const registerPlaceholder = (restoredValue) => {
    const idx = tokenCounter++;
    const token = `[[T${idx}]]`;
    const tokenRegex = new RegExp(`\\[\\[\\s*T\\s*${idx}\\s*\\]\\]`, 'gi');
    restorations.push({ tokenRegex, value: restoredValue });
    return token;
  };

  // Bước 2: Bảo vệ duy nhất các định danh riêng kỹ thuật (`[[T0]]`) không phá vỡ bổ ngữ
  const termsToProtect =
    style === TRANSLATION_STYLES.TECHNICAL
      ? SORTED_IT_TERMS
      : SORTED_IT_TERMS.filter((t) => CORE_PROPER_NOUN_TECH_REGEX.test(t));

  for (const term of termsToProtect) {
    const escaped = escapeRegExp(term);
    // Lookbehind/lookahead an toàn cho ký tự đặc biệt như C++, C#, Node.js, CI/CD
    const pattern = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi');
    working = working.replace(pattern, (matched) => registerPlaceholder(matched));
  }

  return {
    preparedText: working,
    restoreFn: (translated) => {
      let result = String(translated || '');
      for (const entry of restorations) {
        result = result.replace(entry.tokenRegex, entry.value);
      }
      return result;
    }
  };
}

/**
 * Tầng 3: Vietnamese Natural & Author-Voice Polisher.
 * Chuyển hóa bản dịch máy thô (cả Tech Lectures lẫn Storytelling/Podcast) sang tiếng Việt
 * sắc bén, đúng ngữ pháp, sát ý tác giả và mượt tai khi đọc bằng Lồng Tiếng Việt (Voiceover).
 *
 * @param {string} text
 * @param {string} [style=TRANSLATION_STYLES.NATURAL]
 * @returns {string}
 */
export function polishVietnameseItSubtitle(text, style = TRANSLATION_STYLES.NATURAL) {
  let out = String(text || '')
    // Loại bỏ ký tự khoảng trắng vô hình (zero-width space) mà Google Translate đôi khi chèn vào
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();

  if (!out || style === TRANSLATION_STYLES.LITERAL) {
    return out;
  }

  // 1. Sửa các cụm dịch máy cứng nhắc / dịch chữ sang chữ (Calques) phổ biến trong mọi thể loại video
  // Dùng `viRegex` (Unicode word boundaries) để match chính xác 100% từ tiếng Việt có dấu (đ, ở, ố, ể, à, ế...).
  const universalCalquePolishes = [
    // Cấu trúc dịch máy Anh -> Việt cứng nhắc
    [viRegex('nó là (?:rất )?quan trọng để'), 'điều quan trọng là phải'],
    [viRegex('nó là (?:rất )?cần thiết để'), 'cần phải'],
    [viRegex('nó là điều dễ hiểu để'), 'dễ hiểu khi'],
    [viRegex('điều này có nghĩa là rằng'), 'điều này có nghĩa là'],
    [viRegex('có nghĩa là rằng'), 'có nghĩa là'],
    [viRegex('bạn có thể thấy rằng'), 'bạn có thể thấy'],
    [viRegex('chúng ta có thể thấy rằng'), 'chúng ta có thể thấy'],
    [viRegex('bởi vì của'), 'nhờ có'],
    [viRegex('trong thứ tự để'), 'để'],
    [viRegex('làm cho nó có thể để'), 'giúp có thể'],
    [viRegex('làm cho nó có thể'), 'giúp điều đó trở nên khả thi'],
    [viRegex('trên thực tế rằng'), 'thực tế là'],
    [viRegex('một cái gì đó mà'), 'điều gì đó'],
    [viRegex('điều đó là lý do tại sao'), 'đó là lý do vì sao'],
    [viRegex('và điều đó là lý do tại sao'), 'và đó là lý do vì sao'],
    [viRegex('hãy để chúng tôi'), 'chúng ta hãy'],
    [viRegex('nói một cách ngắn gọn'), 'nói ngắn gọn'],

    // Thành ngữ Storytelling / Podcast bị dịch nghĩa đen nếu lọt qua
    [viRegex('(?:ở|vào)\\s+cuối ngày'), 'rốt cuộc thì'],
    [viRegex('đi xuống\\s+(?:một\\s+)?(?:lỗ|hố)\\s+thỏ'), 'cuốn sâu vào vòng xoáy tìm hiểu bất tận'],
    [viRegex('(?:lỗ|hố)\\s+thỏ'), 'vòng xoáy tìm hiểu bất tận'],
    [viRegex('(?:người|yếu tố|kẻ)\\s+thay đổi cuộc chơi'), 'bước ngoặt lớn'],
    [viRegex('con voi trong phòng'), 'vấn đề hiển nhiên mà ai cũng né tránh'],
    [viRegex('đường cong học tập dốc'), 'quá trình học ban đầu rất khó khăn'],
    [viRegex('trái cây treo thấp'), 'những kết quả dễ đạt được ngay'],
    [viRegex('bánh mì và bơ'), 'nền tảng cốt lõi'],
    [viRegex('quấn đầu quanh'), 'thực sự nắm bắt được'],
    [viRegex('cắn viên đạn'), 'chấp nhận thực tế khó khăn'],
    [viRegex('đi thẳng vào cuộc rượt đuổi'), 'đi thẳng vào vấn đề chính'],
    [viRegex('gấu với tôi'), 'hãy kiên nhẫn theo dõi cùng mình'],
    [viRegex('lớp lót bạc'), 'mặt tích cực đáng mừng'],
    [viRegex('trên cùng một trang'), 'cùng chung quan điểm'],
    [viRegex('chạm vào căn cứ'), 'trao đổi nhanh'],
    [viRegex('thức ăn cho suy nghĩ'), 'điều đáng suy ngẫm'],
    [viRegex('không có não'), 'lựa chọn quá hiển nhiên'],
    [viRegex('cảnh báo về spoiler'), 'cảnh báo tiết lộ nội dung'],
    [viRegex('cảnh báo spoiler'), 'cảnh báo tiết lộ nội dung'],
    [viRegex('bằng một hạt muối'), 'một cách thận trọng'],
    [viRegex('mặt tích cực tươi sáng'), 'điểm sáng tích cực'],
    [viRegex('nhược điểm tiềm ẩn'), 'điểm đáng ngại ẩn sau đó'],
    [viRegex('gây được tiếng vang sâu sắc về mặt cảm xúc'), 'chạm sâu đến cảm xúc'],
    [viRegex('tiếng vang sâu sắc về mặt cảm xúc'), 'sự đồng cảm sâu sắc'],
    [viRegex('chạm đến sâu sắc về mặt cảm xúc'), 'chạm sâu đến cảm xúc'],
    [viRegex('bằng cách sử dụng'), 'bằng']
  ];

  for (const [pattern, replacement] of universalCalquePolishes) {
    out = out.replace(pattern, replacement);
  }

  // 2. Hậu xử lý thuật ngữ & trật tự danh-tính từ cho bài giảng CNTT / Lập trình / AI
  const itLecturePolishes = [
    [viRegex('dưới mui xe'), 'bên trong cơ chế hoạt động'],
    [viRegex('bên trong cơ chế bên trong của nó'), 'bên trong cơ chế hoạt động của nó'],
    [viRegex('hoạt động nội bộ ở hậu trường'), 'hoạt động bên trong'],
    [viRegex('ra khỏi hộp'), 'sẵn sàng dùng ngay'],
    [viRegex('từ đầu gối'), 'từ con số không'],
    [viRegex('tấm nồi hơi'), 'mã khung lặp lại'],
    [viRegex('mã soạn sẵn'), 'mã khung lặp lại'],
    [viRegex('mã mẫu lặp đi lặp lại'), 'mã khung lặp lại'],
    [viRegex('mã mẫu lặp lại'), 'mã khung lặp lại'],
    [viRegex('trường hợp cạnh'), 'trường hợp biên'],
    [viRegex('trường hợp ranh giới đặc biệt'), 'trường hợp biên'],
    [viRegex('trường hợp ranh giới'), 'trường hợp biên'],
    [viRegex('(?:điều kiện|tình trạng)\\s+(?:cuộc đua|chạy đua)'), 'lỗi tranh chấp tiến trình'],
    [viRegex('lỗi xung đột đồng thời'), 'lỗi tranh chấp tiến trình'],
    [viRegex('lỗi xung đột luồng'), 'lỗi tranh chấp luồng'],
    [viRegex('kiểm tra độ tỉnh táo'), 'kiểm tra nhanh tính hợp lý'],
    [viRegex('kiểm tra xác minh nhanh'), 'kiểm tra nhanh'],
    [viRegex('sẵn sàng sản xuất'), 'sẵn sàng triển khai thực tế'],
    [viRegex('trong quá trình sản xuất'), 'trong môi trường thực tế'],
    [viRegex('khóa chết'), 'tắc nghẽn deadlock'],
    [viRegex('quá khớp'), 'hiện tượng overfitting'],
    [viRegex('đào tạo người mẫu'), 'huấn luyện mô hình'],
    [viRegex('đào tạo mô hình'), 'huấn luyện mô hình'],
    [viRegex('người phục vụ'), 'server'],
    [viRegex('(?:thùng|vùng)\\s+chứa\\s+(Docker|Kubernetes)'), 'container $1'],
    [viRegex('thùng chứa'), 'container'],
    [viRegex('ống dẫn\\s*(CI\\/CD|dữ liệu)?'), (_, s) => (s ? `pipeline ${s}` : 'pipeline')],
    [viRegex('nút thắt hiệu suất'), 'nút thắt cổ chai hiệu suất'],
    [viRegex('nút thắt lớn'), 'nút thắt cổ chai lớn'],
    [viRegex('khung này'), 'framework này'],
    [viRegex('khung làm việc'), 'framework'],
    [viRegex('tập lệnh\\s+(Python|JavaScript|TypeScript|Node\\.js)'), 'script $1'],
    [viRegex('API REST'), 'REST API'],
    [viRegex('trí tuệ nhân tạo máy học'), 'AI và học máy'],
    [viRegex('phát triển web máy học AI'), 'AI, học máy, phát triển web'],
    [viRegex('tự động hóa và phát triển web máy học AI'), 'AI, học máy, phát triển web và tự động hóa'],

    // Sửa lỗi trật tự bổ ngữ còn sót (nếu có) như "một sẵn sàng triển khai thực tế REST API"
    [
      viRegex('(sẵn sàng triển khai thực tế|tiên tiến hiện đại)\\s+(REST API|API|Docker|Python|React|Node\\.js|Next\\.js|TypeScript|JavaScript|GraphQL)'),
      '$2 $1'
    ]
  ];

  for (const [pattern, replacement] of itLecturePolishes) {
    out = out.replace(pattern, replacement);
  }

  // Khử trùng lặp từ đệm liền kề nếu có (VD: "thực sự thực sự", "nhanh chóng nhanh chóng")
  out = out.replace(/(?<![\p{L}\p{N}_])(thực sự|thật sự|rất|đang|sẽ|nhanh chóng)\s+\1(?![\p{L}\p{N}_])/giu, '$1');

  // Giữ viết hoa chữ cái đầu nếu quy tắc thay thế ở đầu câu tạo ra chữ thường
  if (
    out.length > 1 &&
    /^[a-zàáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/.test(out) &&
    /^[A-ZÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴÈÉẸẺẼÊỀẾỆỂỄÌÍỊỈĨÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠÙÚỤỦŨƯỪỨỰỬỮỲÝỴỶỸĐ]/.test(String(text || '').trim())
  ) {
    out = out.charAt(0).toUpperCase() + out.slice(1);
  }

  return out.replace(/\s+/g, ' ').trim();
}
