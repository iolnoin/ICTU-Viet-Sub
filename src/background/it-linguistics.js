/**
 * @fileoverview IctuSubEdu v1.2 — ICTU IT & Academic Linguistics Engine (100% Free, Offline, 0ms)
 *
 * Nâng tầm chất lượng dịch thuật miễn phí tiệm cận chuẩn bài giảng CNTT / TOEIC / IELTS:
 * 1. Pre-Translation Semantic Idiom & Phrasal Verb Resolver:
 *    - Xử lý trước các thành ngữ và cụm động từ đặc trưng trong bài giảng kỹ thuật & YouTube
 *      (như "under the hood", "out of the box", "from scratch", "edge case", "boilerplate",
 *      "trade-off", "single point of failure", "on the fly", "sanity check"...)
 *      để không bao giờ bị dịch word-by-word ngô nghê.
 * 2. ICTU Computer Science & AI Glossary Protection:
 *    - Bảo vệ hơn 100 thuật ngữ chuyên ngành AI/ML, Python, Web, DevOps, Khoa học máy tính
 *      để giữ nguyên chính xác chuẩn quốc tế.
 * 3. Vietnamese Lecture & Academic Post-Polisher:
 *    - Làm mượt cấu trúc câu dịch máy sang văn phong bài giảng CNTT tiếng Việt tự nhiên, sắc bén.
 */

import { TRANSLATION_STYLES } from '../shared/contracts.esm.js';

/**
 * Các cụm động từ & thành ngữ có thể viết lại sang tiếng Anh chuẩn ngữ nghĩa trước khi dịch
 * để động cơ dịch máy sắp xếp trật tự ngữ pháp tiếng Việt tự nhiên nhất.
 * @type {Array<[RegExp, string]>}
 */
const PRE_TRANSLATION_SEMANTIC_REWRITES = [
  [/\blet(?:'s| us)\s+dive\s+(?:right\s+|deep\s+)?into\b/gi, 'let us explore in detail'],
  [/\bwalk\s+(?:you|us)\s+through\b/gi, 'guide you step by step through'],
  [/\bspin\s+up\s+(?:a|an|the)\b/gi, 'quickly launch a'],
  [/\bat\s+the\s+end\s+of\s+the\s+day\b/gi, 'ultimately'],
  [/\bkeep\s+in\s+mind\s+that\b/gi, 'remember that'],
  [/\bbear\s+in\s+mind\s+that\b/gi, 'remember that'],
  [/\btake\s+it\s+with\s+a\s+grain\s+of\s+salt\b/gi, 'consider it cautiously without blind trust'],
  [/\bin\s+a\s+nutshell\b/gi, 'to summarize briefly'],
  [/\bcut\s+corners\b/gi, 'take shortcuts that reduce quality'],
  [/\bget\s+(?:your|our)\s+hands\s+dirty\b/gi, 'start practicing directly'],
  [/\bunder\s+the\s+hood\b/gi, 'internally behind the scenes'],
  [/\bout\s+of\s+the\s+box\b/gi, 'ready to use immediately without setup'],
  [/\bfrom\s+scratch\b/gi, 'from the very beginning'],
  [/\bon\s+the\s+fly\b/gi, 'dynamically at runtime'],
  [/\brule\s+of\s+thumb\b/gi, 'practical general rule'],
  [/\bsanity\s+check\b/gi, 'quick verification check'],
  [/\bhands-on\b/gi, 'practical step-by-step']
];

/**
 * Từ điển thành ngữ / thuật ngữ danh từ CNTT cần ánh xạ chính xác sang tiếng Việt chuyên ngành
 * thông qua placeholder an toàn (không bị dịch sai thành nghĩa đen).
 * @type {Array<[RegExp, string]>}
 */
const EXACT_IT_CONCEPT_MAP = [
  [/\bsingle\s+point\s+of\s+failure\b/gi, 'điểm lỗi duy nhất (SPOF)'],
  [/\btechnical\s+debt\b/gi, 'nợ kỹ thuật'],
  [/\bboilerplate\s+code\b/gi, 'mã khung lặp lại (boilerplate)'],
  [/\bboilerplate\b/gi, 'mã khung lặp lại'],
  [/\bedge\s+cases\b/gi, 'các trường hợp biên (edge cases)'],
  [/\bedge\s+case\b/gi, 'trường hợp biên (edge case)'],
  [/\btrade-offs\b/gi, 'các sự đánh đổi kỹ thuật'],
  [/\btrade-off\b/gi, 'sự đánh đổi kỹ thuật'],
  [/\btradeoffs\b/gi, 'các sự đánh đổi kỹ thuật'],
  [/\btradeoff\b/gi, 'sự đánh đổi kỹ thuật'],
  [/\bbottlenecks\b/gi, 'các nút thắt cổ chai'],
  [/\bbottleneck\b/gi, 'nút thắt cổ chai'],
  [/\brace\s+conditions\b/gi, 'lỗi tranh chấp tiến trình (race condition)'],
  [/\brace\s+condition\b/gi, 'lỗi tranh chấp tiến trình (race condition)'],
  [/\bmemory\s+leaks\b/gi, 'lỗi rò rỉ bộ nhớ'],
  [/\bmemory\s+leak\b/gi, 'rò rỉ bộ nhớ'],
  [/\bstate-of-the-art\b/gi, 'tiên tiến nhất hiện nay (SOTA)'],
  [/\bstate\s+of\s+the\s+art\b/gi, 'tiên tiến nhất hiện nay (SOTA)'],
  [/\bproduction-ready\b/gi, 'sẵn sàng triển khai thực tế'],
  [/\bbest\s+practices\b/gi, 'các quy chuẩn thực hành tốt nhất'],
  [/\bbest\s+practice\b/gi, 'quy chuẩn thực hành tốt nhất'],
  [/\bproof\s+of\s+concept\b/gi, 'bản thử nghiệm ý tưởng (PoC)'],
  [/\bdependency\s+injection\b/gi, 'tiêm phụ thuộc (Dependency Injection)'],
  [/\bgarbage\s+collection\b/gi, 'thu gom rác bộ nhớ (Garbage Collection)'],
  [/\btime\s+complexity\b/gi, 'độ phức tạp thời gian'],
  [/\bspace\s+complexity\b/gi, 'độ phức tạp không gian bộ nhớ'],
  [/\bbinary\s+search\b/gi, 'tìm kiếm nhị phân (Binary Search)'],
  [/\bhash\s+map\b/gi, 'bảng băm (Hash Map)'],
  [/\blinked\s+list\b/gi, 'danh sách liên kết (Linked List)'],
  [/\bneural\s+network\b/gi, 'mạng nơ-ron (Neural Network)'],
  [/\bmachine\s+learning\b/gi, 'học máy (Machine Learning)'],
  [/\bdeep\s+learning\b/gi, 'học sâu (Deep Learning)'],
  [/\bgradient\s+descent\b/gi, 'thuật toán Gradient Descent'],
  [/\bvector\s+database\b/gi, 'cơ sở dữ liệu vector']
];

/**
 * Danh sách thuật ngữ chuyên ngành CNTT & AI chuẩn quốc tế (ICTU IT Glossary)
 * luôn được bảo vệ giữ nguyên tiếng Anh khi ở chế độ `TECHNICAL`, `ACADEMIC`, hoặc `NATURAL`.
 */
export const ICTU_IT_PROTECTED_TERMS = [
  'Next.js', 'Node.js', 'Vue.js', 'React', 'Angular', 'Svelte', 'TypeScript', 'JavaScript',
  'Python', 'C++', 'C#', 'Golang', 'Rust', 'Java', 'Kotlin', 'Swift',
  'Docker', 'Kubernetes', 'CI/CD', 'DevOps', 'GitHub', 'GitLab', 'Git',
  'Pull Request', 'Commit', 'Branch', 'Merge', 'Deploy', 'Deployment',
  'Microservices', 'Serverless', 'API Gateway', 'REST API', 'GraphQL', 'gRPC',
  'WebSocket', 'Webhook', 'Middleware', 'Load Balancer', 'Reverse Proxy',
  'Backend', 'Frontend', 'Full-stack', 'Fullstack',
  'PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'SQLite', 'SQL', 'NoSQL',
  'PyTorch', 'TensorFlow', 'Scikit-learn', 'Pandas', 'NumPy', 'Jupyter',
  'Transformer', 'Backpropagation', 'Overfitting', 'Underfitting', 'Fine-tuning',
  'Embedding', 'Embeddings', 'LLM', 'RAG', 'Prompt', 'Token', 'Tensor', 'Epoch',
  'Service Worker', 'Content Script', 'Shadow DOM', 'DOM', 'HTML', 'CSS', 'JSON', 'YAML',
  'OAuth', 'JWT', 'HTTPS', 'HTTP', 'DNS', 'TCP', 'UDP', 'SSH', 'SSL', 'TLS',
  'Async/Await', 'Callback', 'Closure', 'Promise', 'Deadlock', 'Big O',
  'Framework', 'Library', 'Component', 'Props', 'Endpoint', 'Payload',
  'Latency', 'Throughput', 'Cache', 'Caching', 'Refactor', 'Refactoring',
  'Debug', 'Debugger', 'Breakpoint', 'Compiler', 'Runtime', 'SDK', 'CLI', 'IDE', 'API', 'UI/UX'
];

// Sắp xếp từ dài đến ngắn để match cụm dài trước (VD: "REST API" trước "API", "Node.js" trước "Node")
const SORTED_IT_TERMS = [...ICTU_IT_PROTECTED_TERMS].sort((a, b) => b.length - a.length);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Chuẩn bị văn bản tiếng Anh trước khi gửi sang bộ dịch miễn phí:
 * 1. Chuẩn hóa ngữ nghĩa thành ngữ/cụm động từ bài giảng CNTT.
 * 2. Thay thế các khái niệm CNTT dễ dịch sai bằng placeholder an toàn `[[C0]]`.
 * 3. Bảo vệ thuật ngữ tiếng Anh chuyên ngành bằng placeholder `[[T0]]`.
 *
 * @param {string} text
 * @param {string} style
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

  // Bước 1: Viết lại các cụm động từ/thành ngữ sang tiếng Anh chuẩn ngữ nghĩa
  for (const [regex, replacement] of PRE_TRANSLATION_SEMANTIC_REWRITES) {
    working = working.replace(regex, replacement);
  }

  /** @type {Array<{ tokenRegex: RegExp, value: string }>} */
  const restorations = [];
  let tokenCounter = 0;

  const registerPlaceholder = (prefix, restoredValue) => {
    const idx = tokenCounter++;
    const token = `[[${prefix}${idx}]]`;
    const tokenRegex = new RegExp(`\\[\\[\\s*${prefix}\\s*${idx}\\s*\\]\\]`, 'gi');
    restorations.push({ tokenRegex, value: restoredValue });
    return token;
  };

  // Bước 2: Bảo vệ các khái niệm CNTT chuyên sâu (chỉ dùng cho TECHNICAL, ACADEMIC, NATURAL)
  if (
    style === TRANSLATION_STYLES.TECHNICAL ||
    style === TRANSLATION_STYLES.ACADEMIC ||
    style === TRANSLATION_STYLES.NATURAL
  ) {
    for (const [regex, viConcept] of EXACT_IT_CONCEPT_MAP) {
      working = working.replace(regex, () => registerPlaceholder('C', viConcept));
    }
  }

  // Bước 3: Bảo vệ thuật ngữ tiếng Anh ICTU Glossary (toàn bộ cho TECHNICAL, cốt lõi cho NATURAL/ACADEMIC)
  const termsToProtect =
    style === TRANSLATION_STYLES.TECHNICAL
      ? SORTED_IT_TERMS
      : SORTED_IT_TERMS.filter((t) =>
          /^(C\+\+|C#|CI\/CD|UI\/UX|API|REST API|API Gateway|GraphQL|gRPC|Docker|Kubernetes|GitHub|GitLab|Python|TypeScript|JavaScript|Node\.js|Next\.js|React|PyTorch|TensorFlow|Scikit-learn|PostgreSQL|MongoDB|Redis|SQL|NoSQL|JSON|YAML|HTML|CSS|DOM|OAuth|JWT|HTTP|HTTPS|LLM|RAG|DevOps|Microservices|Overfitting|Deadlock|Big O)$/i.test(
            t
          )
        );

  for (const term of termsToProtect) {
    const escaped = escapeRegExp(term);
    // Dùng lookbehind/lookahead an toàn cho cả ký tự đặc biệt như C++, C#, Node.js, CI/CD
    const pattern = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi');
    working = working.replace(pattern, (matched) => registerPlaceholder('T', matched));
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
 * Hậu xử lý bản dịch tiếng Việt chuyên biệt cho bài giảng CNTT & học thuật ICTU:
 * sửa các cụm dịch máy ngô nghê còn sót lại sang văn phong chuẩn kỹ sư/giảng viên Việt Nam.
 *
 * @param {string} text
 * @param {string} style
 * @returns {string}
 */
export function polishVietnameseItSubtitle(text, style = TRANSLATION_STYLES.NATURAL) {
  let out = String(text || '').trim();
  if (!out || style === TRANSLATION_STYLES.LITERAL) {
    return out;
  }

  const itLecturePolishes = [
    [/\bdưới mui xe\b/gi, 'bên trong cơ chế hoạt động'],
    [/\bra khỏi hộp\b/gi, 'sẵn sàng dùng ngay không cần cấu hình'],
    [/\btừ đầu gối\b/gi, 'từ con số không'],
    [/\btấm nồi hơi\b/gi, 'mã khung lặp lại'],
    [/\btrường hợp cạnh\b/gi, 'trường hợp biên'],
    [/\bđiều kiện cuộc đua\b/gi, 'lỗi tranh chấp tiến trình (race condition)'],
    [/\bkhóa chết\b/gi, 'tắc nghẽn deadlock'],
    [/\bngười phục vụ\b/gi, 'server'],
    [/\bthùng chứa\s*(Docker)?\b/gi, (_, d) => (d ? 'container Docker' : 'container')],
    [/\bống dẫn\s*(CI\/CD|dữ liệu)?\b/gi, (_, s) => (s ? `pipeline ${s}` : 'pipeline')],
    [/\bđộ trễ mạng\b/gi, 'độ trễ (latency)'],
    [/\bquá khớp\b/gi, 'hiện tượng overfitting'],
    [/\btrong quá trình sản xuất\b/gi, 'trong môi trường thực tế (production)'],
    [/\btrí tuệ nhân tạo máy học\b/gi, 'AI và học máy'],
    [/\bphát triển web máy học AI\b/gi, 'AI, học máy, phát triển web'],
    [/\btự động hóa và phát triển web máy học AI\b/gi, 'AI, học máy, phát triển web và tự động hóa']
  ];

  for (const [pattern, replacement] of itLecturePolishes) {
    out = out.replace(pattern, replacement);
  }

  return out.replace(/\s+/g, ' ').trim();
}
