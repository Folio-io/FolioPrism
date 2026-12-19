'use strict';

/** 翻译引擎纯辅助工具：语言映射、分块、响应解析、语种识别、词形还原与内置离线词典 */

const { LANGS, langInfo, baseLang } = require('./config');

const BING_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
const LANG_CODE_RE = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/, DOUBLE_CONS_RE = /([bcdfghjklmnpqrstvwxyz])\1$/;
const posInt = (v, d) => (Number.isFinite(v) && v > 0 ? v : d);

function splitLong(text, max = 1800) {
  if (text.length <= max) return [text];
  const parts = [];
  for (let rest = text; rest.length > max;) {
    const win = rest.slice(0, max);
    let cut = -1, mm;
    for (const re = /[.!?。！？؟۔।॥]\s|[.!?。！？؟۔।॥]$/g; (mm = re.exec(win)) !== null;) cut = mm.index + 1;
    if (cut <= 0) cut = win.lastIndexOf(' ') > 0 ? win.lastIndexOf(' ') : max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
    if (rest.length <= max) { if (rest) parts.push(rest); break; }
  }
  return parts;
}

const googleEndpoints = (text, target) => {
  const q = encodeURIComponent(text), tl = encodeURIComponent(target);
  return [
    { url: `https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl=${tl}&dt=t&q=${q}`, kind: 'single' },
    { url: `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${tl}&dt=t&q=${q}`, kind: 'single' },
    { url: `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${tl}&q=${q}`, kind: 'flat' },
  ];
};

function parseGoogleBody(body, kind) {
  const data = JSON.parse(body);
  if (!Array.isArray(data)) return '';
  if (kind !== 'flat') return Array.isArray(data[0]) ? data[0].map((seg) => (typeof seg?.[0] === 'string' ? seg[0] : '')).join('') : '';
  if (data.every((x) => typeof x === 'string')) return data.join('');
  return data.filter(Array.isArray).map((r) => (
    r.every((x) => typeof x === 'string') ? (r.length === 2 && LANG_CODE_RE.test(r[1]) ? r[0] : r.join('')) : (typeof r[0] === 'string' ? r[0] : '')
  )).join('');
}

function parseJsonArray(content) {
  let s = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const a = s.indexOf('['), b = s.lastIndexOf(']');
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  const arr = JSON.parse(s);
  if (!Array.isArray(arr)) throw new Error('模型没有返回数组');
  return arr.map((x) => (typeof x === 'string' ? x : String(x ?? '')));
}

const STOPWORDS = Object.fromEntries(Object.entries({
  en: 'the and of to is in that for with as on this are be', fr: 'le la les des et une un du est que pour dans avec sur',
  de: 'der die das und ist ein eine mit für auf den dem des nicht', es: 'el la los las y una un es que para con en por del',
  pt: 'o a os as e uma um é que para com em por do da', it: 'il la i le e una un è che per con in di del',
  nl: 'de het een en is van dat voor met op niet zijn', pl: 'i w na z do jest nie że się oraz dla od',
  tr: 've bir bu için ile da de olan gibi çok daha', vi: 'và của là không có được trong cho với một những',
  id: 'dan yang untuk dengan adalah ini itu dari pada tidak',
}).map(([k, v]) => [k, new Set(v.split(' '))]));
const DIACRITIC_LANGS = [[/[ăâđêôơư]/i, 'vi'], [/[ğışçöü]/i, 'tr'], [/[ąćęłńóśźż]/i, 'pl'], [/[äöüß]/, 'de'], [/[ãõ]/i, 'pt'], [/[ñ¿¡]/i, 'es'], [/œ/, 'fr']];

function heuristicLang(text) {
  const s = String(text || '').toLowerCase();
  for (const [re, code] of DIACRITIC_LANGS) if (re.test(s)) return code;
  const words = s.match(/[a-zà-ÿ']+/g) || [];
  if (!words.length) return '';
  let best = '', bestCount = 0;
  for (const [lang, set] of Object.entries(STOPWORDS)) {
    let n = 0; for (const w of words) if (set.has(w)) n++;
    if (n > bestCount) { bestCount = n; best = lang; }
  }
  return bestCount >= 2 ? best : 'en';
}

const bingLang = (t) => langInfo(t)?.bing || (/^zh/i.test(String(t || 'zh-CN')) ? (/TW|Hant/i.test(String(t)) ? 'zh-Hant' : 'zh-Hans') : baseLang(t) || 'en');
const targetLanguageName = (t) => langInfo(t)?.name || LANGS[baseLang(t)]?.name || baseLang(t) || '目标语言';
const bingPostHeaders = (a, form) => {
  const origin = a?.host || 'https://www.bing.com';
  return { 'User-Agent': BING_UA, 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${origin}/translator`, Origin: origin, 'Content-Length': String(Buffer.byteLength(form)), ...(a?.cookie ? { Cookie: a.cookie } : {}) };
};

const IRREG = new Map(
  'was:be were:be been:be being:be had:have has:have did:do done:do went:go gone:go made:make found:find took:take taken:take gave:give given:give saw:see seen:see came:come knew:know known:know got:get gotten:get said:say thought:think told:tell became:become shown:show showed:show left:leave felt:feel brought:bring began:begin begun:begin kept:keep held:hold wrote:write written:write stood:stand heard:hear meant:mean met:meet ran:run paid:pay sat:sit spoke:speak spoken:speak led:lead grew:grow grown:grow lost:lose fell:fall fallen:fall sent:send built:build understood:understand drew:draw drawn:draw broke:break broken:break spent:spend rose:rise risen:rise drove:drive driven:drive bought:buy chose:choose chosen:choose better:good best:good worse:bad worst:bad children:child men:man women:woman people:person mice:mouse feet:foot teeth:tooth analyses:analysis criteria:criterion phenomena:phenomenon hypotheses:hypothesis theses:thesis matrices:matrix indices:index vertices:vertex axes:axis data:datum radii:radius spectra:spectrum'
    .split(' ').map((p) => p.split(':'))
);

function lemmatizeEnglish(word, matchFn) {
  const w = String(word || '').trim().toLowerCase();
  if (!/^[a-z]{2,32}$/.test(w)) return matchFn ? '' : w;
  const cands = [], add = (c) => { if (c && c.length >= 2 && c !== w && !cands.includes(c)) cands.push(c); };
  const addStem = (st) => { if (DOUBLE_CONS_RE.test(st)) add(st.slice(0, -1)); add(st); add(`${st}e`); };
  if (IRREG.has(w)) add(IRREG.get(w));
  if (w.length > 4 && w.endsWith('ies')) add(`${w.slice(0, -3)}y`);
  if (w.length > 4 && w.endsWith('ves')) { add(`${w.slice(0, -3)}f`); add(`${w.slice(0, -3)}fe`); }
  if (w.length > 3 && w.endsWith('es')) /(?:sh|ch|x|z|s|o)es$/.test(w) ? add(w.slice(0, -2)) : (add(w.slice(0, -1)), add(w.slice(0, -2)));
  if (w.length > 3 && w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) add(w.slice(0, -1));
  if (w.length > 4 && w.endsWith('ied')) add(`${w.slice(0, -3)}y`);
  if (w.length > 4 && w.endsWith('ed')) addStem(w.slice(0, -2));
  if (w.length > 5 && w.endsWith('ing')) addStem(w.slice(0, -3));
  if (w.length > 4 && (w.endsWith('ier') || w.endsWith('iest'))) add(`${w.slice(0, w.endsWith('iest') ? -4 : -3)}y`);
  else if (w.length > 4 && (w.endsWith('er') || w.endsWith('est'))) addStem(w.slice(0, w.endsWith('est') ? -3 : -2));
  return typeof matchFn === 'function' ? cands.find(matchFn) || '' : cands[0] || w;
}

const OFFLINE_DICT = new Map(`
abstract|ˈæbstrækt|n. 摘要；adj. 抽象的|achieve|əˈtʃiːv|v. 实现，达到|adapt|əˈdæpt|v. 适应，调整|algorithm|ˈælɡərɪðəm|n. 算法|allocate|ˈæləkeɪt|v. 分配，配置|alternative|ɔːlˈtɜːrnətɪv|n. 替代方案；adj. 备选的|ambiguous|æmˈbɪɡjuəs|adj. 模糊的，有歧义的|analysis|əˈnæləsɪs|n. 分析，解析|analyze|ˈænəlaɪz|v. 分析，研究|anomaly|əˈnɑːməli|n. 异常，反常现象|approach|əˈproʊtʃ|n. 方法，途径；v. 接近|approximate|əˈprɑːksɪmət|adj. 近似的；v. 近似|arbitrary|ˈɑːrbɪtreri|adj. 任意的，武断的|architecture|ˈɑːrkɪtektʃər|n. 架构，体系结构|assess|əˈses|v. 评估，评价|assume|əˈsuːm|v. 假设，假定|assumption|əˈsʌmpʃn|n. 假设，前提|attribute|ˈætrɪbjuːt|n. 属性，特征；v. 归因于|augment|ɔːɡˈment|v. 增强，扩充|benchmark|ˈbentʃmɑːrk|n. 基准，评测标准|bias|ˈbaɪəs|n. 偏置，偏差，偏见|boundary|ˈbaʊndri|n. 边界，分界线|bottleneck|ˈbɑːtlnek|n. 瓶颈|calibrate|ˈkælɪbreɪt|v. 校准，标定|capacity|kəˈpæsəti|n. 容量，能力|causal|ˈkɔːzl|adj. 因果的|cluster|ˈklʌstər|n. 聚类，集群；v. 聚集|coherent|koʊˈhɪrənt|adj. 连贯的，一致的|compatible|kəmˈpætəbl|adj. 兼容的|component|kəmˈpoʊnənt|n. 组件，成分|comprehensive|ˌkɑːmprɪˈhensɪv|adj. 全面的，综合的|concept|ˈkɑːnsept|n. 概念，观念|conclusion|kənˈkluːʒn|n. 结论，推论|concurrent|kənˈkɜːrənt|adj. 并发的，同时发生的|confidence|ˈkɑːnfɪdəns|n. 置信度，信心|consensus|kənˈsensəs|n. 共识，一致意见|consistent|kənˈsɪstənt|adj. 一致的，稳定的|constraint|kənˈstreɪnt|n. 约束，限制|context|ˈkɑːntekst|n. 上下文，背景|continuous|kənˈtɪnjuəs|adj. 连续的，持续的
contrast|ˈkɑːntræst|n. 对比，差异；v. 对照|converge|kənˈvɜːrdʒ|v. 收敛，汇聚|correlation|ˌkɔːrəˈleɪʃn|n. 相关性，关联|criterion|kraɪˈtɪriən|n. 标准，准则|crucial|ˈkruːʃl|adj. 至关重要的|decay|dɪˈkeɪ|n./v. 衰减，衰退|decompose|ˌdiːkəmˈpoʊz|v. 分解，拆解|deduce|dɪˈduːs|v. 演绎，推断|degrade|dɪˈɡreɪd|v. 退化，降级|demonstrate|ˈdemənstreɪt|v. 证明，展示|dense|dens|adj. 稠密的，密集的|deploy|dɪˈplɔɪ|v. 部署|derive|dɪˈraɪv|v. 推导，源自|detect|dɪˈtekt|v. 检测，发现|dimension|daɪˈmenʃn|n. 维度，尺寸|discrete|dɪˈskriːt|adj. 离散的|distinct|dɪˈstɪŋkt|adj. 截然不同的，清晰的|distribution|ˌdɪstrɪˈbjuːʃn|n. 分布，分配|domain|doʊˈmeɪn|n. 领域，定义域|dynamic|daɪˈnæmɪk|adj. 动态的；n. 动力学|effective|ɪˈfektɪv|adj. 有效的|efficient|ɪˈfɪʃnt|adj. 高效的|eliminate|ɪˈlɪmɪneɪt|v. 消除，剔除|embed|ɪmˈbed|v. 嵌入，植入|emerge|ɪˈmɜːrdʒ|v. 涌现，出现|empirical|ɪmˈpɪrɪkl|adj. 实证的，经验的|encode|ɪnˈkoʊd|v. 编码|enhance|ɪnˈhæns|v. 增强，提高|entity|ˈentəti|n. 实体|equation|ɪˈkweɪʒn|n. 方程，等式|equivalent|ɪˈkwɪvələnt|adj. 等价的，等效的|essential|ɪˈsenʃl|adj. 必要的，本质的|estimate|ˈestɪmeɪt|v. 估计；n. 估计值|evaluate|ɪˈvæljueɪt|v. 评估，求值|evidence|ˈevɪdəns|n. 证据，依据|explicit|ɪkˈsplɪsɪt|adj. 显式的，明确的|exploit|ɪkˈsplɔɪt|v. 充分利用，开发|extract|ɪkˈstrækt|v. 提取，抽取|feature|ˈfiːtʃər|n. 特征，特性|feasible|ˈfiːzəbl|adj. 可行的
finite|ˈfaɪnaɪt|adj. 有限的|formulate|ˈfɔːrmjuleɪt|v. 表述，构建公式|framework|ˈfreɪmwɜːrk|n. 框架，体系|fundamental|ˌfʌndəˈmentl|adj. 基本的，根本的|generate|ˈdʒenəreɪt|v. 生成，产生|gradient|ˈɡreɪdiənt|n. 梯度，斜率|heuristic|hjuˈrɪstɪk|adj. 启发式的；n. 启发式方法|hierarchy|ˈhaɪərɑːrki|n. 层级，层次结构|hypothesis|haɪˈpɑːθəsɪs|n. 假设，假说|identify|aɪˈdentɪfaɪ|v. 识别，确定|illustrate|ˈɪləstreɪt|v. 说明，阐明|implement|ˈɪmplɪment|v. 实现，执行|implicit|ɪmˈplɪsɪt|adj. 隐式的，含蓄的|imply|ɪmˈplaɪ|v. 意味着，隐含|incorporate|ɪnˈkɔːrpəreɪt|v. 融入，整合|independent|ˌɪndɪˈpendənt|adj. 独立的|index|ˈɪndeks|n. 索引，指标|infer|ɪnˈfɜːr|v. 推断，推理|inference|ˈɪnfərəns|n. 推理，推断|inherent|ɪnˈhɪrənt|adj. 固有的，内在的|insight|ˈɪnsaɪt|n. 洞察，见解|instance|ˈɪnstəns|n. 实例，例子|integrate|ˈɪntɪɡreɪt|v. 集成，整合|interpret|ɪnˈtɜːrprət|v. 解释，解读|intrinsic|ɪnˈtrɪnzɪk|adj. 内在的，本质的|invariant|ɪnˈveriənt|adj. 不变的；n. 不变量|iterate|ˈɪtəreɪt|v. 迭代，重复|justify|ˈdʒʌstɪfaɪ|v. 证明……合理|kernel|ˈkɜːrnl|n. 核函数，内核|latent|ˈleɪtnt|adj. 潜在的，隐含的|leverage|ˈlevərɪdʒ|v. 充分利用；n. 杠杆|linear|ˈlɪniər|adj. 线性的|magnitude|ˈmæɡnɪtuːd|n. 量级，大小|margin|ˈmɑːrdʒɪn|n. 间隔，边缘，余量|matrix|ˈmeɪtrɪks|n. 矩阵|mechanism|ˈmekənɪzəm|n. 机制，机理|metric|ˈmetrɪk|n. 指标，度量|mitigate|ˈmɪtɪɡeɪt|v. 缓解，减轻|notation|noʊˈteɪʃn|n. 记号，表示法|novel|ˈnɑːvl|adj. 新颖的
objective|əbˈdʒektɪv|n. 目标；adj. 客观的|observe|əbˈzɜːrv|v. 观察，观测|optimal|ˈɑːptɪml|adj. 最优的，最佳的|optimize|ˈɑːptɪmaɪz|v. 优化|orthogonal|ɔːrˈθɑːɡənl|adj. 正交的|overhead|ˈoʊvərhed|n. 开销，额外成本|paradigm|ˈpærədaɪm|n. 范式，典范|parallel|ˈpærəlel|adj. 并行的，平行的|parameter|pəˈræmɪtər|n. 参数|partition|pɑːrˈtɪʃn|n. 划分，分区；v. 分割|penalty|ˈpenəlti|n. 惩罚项，罚分|performance|pərˈfɔːrməns|n. 性能，表现|phenomenon|fəˈnɑːmɪnən|n. 现象|pipeline|ˈpaɪplaɪn|n. 流水线，管线|precision|prɪˈsɪʒn|n. 精度，查准率|predict|prɪˈdɪkt|v. 预测，预言|preliminary|prɪˈlɪmɪneri|adj. 初步的，预备的|premise|ˈpremɪs|n. 前提，假定|principle|ˈprɪnsəpl|n. 原理，原则|prior|ˈpraɪər|adj. 先验的，先前的|probability|ˌprɑːbəˈbɪləti|n. 概率，可能性|propagate|ˈprɑːpəɡeɪt|v. 传播，扩散|property|ˈprɑːpərti|n. 性质，属性|propose|prəˈpoʊz|v. 提出，建议|protocol|ˈproʊtəkɑːl|n. 协议，规程|proxy|ˈprɑːksi|n. 代理，替代指标|query|ˈkwɪri|n./v. 查询，询问|ratio|ˈreɪʃioʊ|n. 比率，比例|recall|rɪˈkɔːl|n. 召回率；v. 回忆|recursive|rɪˈkɜːrsɪv|adj. 递归的|redundant|rɪˈdʌndənt|adj. 冗余的|refine|rɪˈfaɪn|v. 精炼，细化|reinforce|ˌriːɪnˈfɔːrs|v. 强化，增强|relevant|ˈreləvənt|adj. 相关的|reliable|rɪˈlaɪəbl|adj. 可靠的|replicate|ˈreplɪkeɪt|v. 复制，复现|represent|ˌreprɪˈzent|v. 表示，表征|residual|rɪˈzɪdʒuəl|n. 残差；adj. 剩余的|retrieve|rɪˈtriːv|v. 检索，取回|rigorous|ˈrɪɡərəs|adj. 严谨的，严格的
robust|roʊˈbʌst|adj. 鲁棒的，稳健的|scalar|ˈskeɪlər|n. 标量|scenario|səˈnærioʊ|n. 场景，方案|schema|ˈskiːmə|n. 模式，架构|semantic|sɪˈmæntɪk|adj. 语义的|sequence|ˈsiːkwəns|n. 序列，顺序|significant|sɪɡˈnɪfɪkənt|adj. 显著的，重要的|simulate|ˈsɪmjuleɪt|v. 模拟，仿真|sparse|spɑːrs|adj. 稀疏的|spatial|ˈspeɪʃl|adj. 空间的|spectrum|ˈspektrəm|n. 谱，光谱，范围|stochastic|stəˈkæstɪk|adj. 随机的|strategy|ˈstrætədʒi|n. 策略|subsequent|ˈsʌbsɪkwənt|adj. 随后的，后续的|substantial|səbˈstænʃl|adj. 大量的，实质性的|subtle|ˈsʌtl|adj. 微妙的，细微的|sufficient|səˈfɪʃnt|adj. 充分的，足够的|survey|ˈsɜːrveɪ|n. 综述，调查|symmetric|sɪˈmetrɪk|adj. 对称的|synthesis|ˈsɪnθəsɪs|n. 合成，综合|temporal|ˈtempərəl|adj. 时间的，时序的|theorem|ˈθiːərəm|n. 定理|thesis|ˈθiːsɪs|n. 论文，论题|threshold|ˈθreʃhoʊld|n. 阈值，门槛|throughput|ˈθruːpʊt|n. 吞吐量|token|ˈtoʊkən|n. 词元，令牌|topology|təˈpɑːlədʒi|n. 拓扑结构|trajectory|trəˈdʒektəri|n. 轨迹，轨道|traverse|trəˈvɜːrs|v. 遍历，穿越|trivial|ˈtrɪviəl|adj. 平凡的，微不足道的|underlying|ˌʌndərˈlaɪɪŋ|adj. 底层的，潜在的|uniform|ˈjuːnɪfɔːrm|adj. 均匀的，一致的|utilize|ˈjuːtəlaɪz|v. 利用，使用|validate|ˈvælɪdeɪt|v. 验证，校验|variance|ˈveriəns|n. 方差，变化|variant|ˈveriənt|n. 变体，变种|vector|ˈvektər|n. 向量，矢量|verify|ˈverɪfaɪ|v. 验证，核实|vertex|ˈvɜːrteks|n. 顶点|viable|ˈvaɪəbl|adj. 可行的
`.trim().split(/\r?\n/).flatMap((ln) => {
  const cols = ln.split('|'), out = [];
  for (let i = 0; i + 2 < cols.length; i += 3) out.push([cols[i], { p: cols[i + 1], m: cols[i + 2].split('；') }]);
  return out;
}));

function offlineDictLookup(word) {
  const q = String(word || '').trim();
  if (!/^[A-Za-z][A-Za-z'-]{1,30}$/.test(q)) return null;
  const low = q.toLowerCase(), entry = OFFLINE_DICT.get(low) || OFFLINE_DICT.get(lemmatizeEnglish(low, (c) => OFFLINE_DICT.has(c)));
  return entry ? { word: q, phonetic: entry.p, meanings: entry.m.slice(), source: 'local-dict' } : null;
}

module.exports = {
  BING_UA, posInt, splitLong, googleEndpoints, parseGoogleBody, parseJsonArray,
  STOPWORDS, heuristicLang, bingLang, bingPostHeaders, targetLanguageName, lemmatizeEnglish, offlineDictLookup,
};
