'use strict';
// Built-in assistant. Two layers:
//  1. A local, offline, rule-based helper (always available, answers in the user's language: en, vi, zh, ja, ko, es, fr).
//  2. An OPTIONAL external language model via any OpenAI-compatible endpoint configured by the Hub owner
//     (AI_BASE_URL / AI_MODEL / AI_API_KEY). Nothing is sent anywhere unless the owner configures it.
const http = require('http');
const https = require('https');
const appKnowledge = require('./assistant-knowledge');

const SUPPORTED_LANGS = new Set(['en', 'vi', 'zh', 'ja', 'ko', 'es', 'fr']);
const VI_UNIQUE = /[ăắằẳẵặđơớờởỡợưứừửữựạảãấầẩẫậẹẻẽếềểễệỉĩịọỏõốồổỗộụủũỳỷỹỵ]/i;
const VI_CHARS = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const VI_WORDS = /\b(xin chao|chao ban|toi|ban|minh|lam sao|lam the nao|giup|dang bai|theo doi|cam on|ung dung|nhom|tin nhan|bao mat|sao luu|khong|duoc|nhu the nao|cach|mang luoi|dong bo|bai viet)\b/i;
const JA_KANA = /[\u3040-\u309f\u30a0-\u30ff\uff66-\uff9f]/;
const KO_HANGUL = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/;
const ZH_HANZI = /[\u4e00-\u9fff]/;
const ES_MARKERS = /[ñ¿¡]|(\b(hola|como|cómo|funciona|puedo|publicar|publicacion|publicación|archivo|privacidad|ayuda|gracias|cuenta|mensaje|grupo|seguridad|copia|respaldo|contrasena|contraseña|idioma|ajustes|seguidores|marcadores)\b)/i;
const FR_MARKERS = /[çœ]|(\b(bonjour|salut|comment|fonctionne|puis-je|publier|publication|fichier|confidentialite|confidentialité|reseau|réseau|aide|merci|compte|groupe|securite|sécurité|sauvegarde|mot de passe|langue|parametres|paramètres|abonnes|abonnés|favoris)\b)/i;

function detectLang(text, hint) {
  const t = String(text || '');
  if (JA_KANA.test(t)) return 'ja';
  if (KO_HANGUL.test(t)) return 'ko';
  if (ZH_HANZI.test(t)) return 'zh';
  if (VI_UNIQUE.test(t)) return 'vi';
  if (VI_WORDS.test(t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase())) return 'vi';
  if (ES_MARKERS.test(t)) return 'es';
  if (FR_MARKERS.test(t)) return 'fr';
  if (VI_CHARS.test(t)) return 'vi';
  if (/[a-z]{3,}/i.test(t)) return 'en';
  return SUPPORTED_LANGS.has(hint) ? hint : 'en';
}

const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').toLowerCase();
const INTENTS = [
  ['greet', /(\b(hi|hello|hey|xin chao|chao|good morning|good evening|hola|buenos dias|bonjour|salut)\b|你好|您好|こんにちは|こんばんは|안녕|안녕하세요)/],
  ['thanks', /(\b(thanks|thank you|cam on|gracias|merci)\b|谢谢|ありがとう|감사합니다|고마워)/],
  ['post', /(post|tweet|publish|dang bai|viet bai|bai viet|hashtag|composer|publicar|publicacion|publier|publication|发布|发帖|帖子|投稿|ポスト|게시|작성|글쓰기)/],
  ['edit_delete', /(edit post|delete post|sua bai|xoa bai|tombstone|editar|eliminar|supprimer|modifier|编辑|删除|編集|削除|수정|삭제)/],
  ['follow', /(follow|friend|theo doi|ban be|ket ban|unfollow|seguir|seguidores|amigo|suivre|abonnes|关注|粉丝|フォロー|フォロワー|팔로우|팔로워|친구)/],
  ['media', /(photo|image|video|audio|upload|media|anh|tai len|am thanh|file|tep|attachment|archivo|imagen|adjuntar|fichier|发送图片|上传|图片|视频|文件|画像|動画|ファイル|添付|사진|동영상|파일|첨부)/],
  ['groups', /(group|community|nhom|cong dong|grupo|comunidad|groupe|communaute|群组|社区|グループ|コミュニティ|그룹|커뮤니티)/],
  ['privacy', /(privacy|private|public|visib|who can see|rieng tu|cong khai|ai co the xem|an toan|bao mat|security|privacidad|seguridad|privado|confidentialite|securite|prive|隐私|私密|安全|公开|プライバシー|非公開|セキュリティ|개인정보|비공개|보안)/],
  ['presence', /(local only|only local|chi cuc bo|cuc bo|on the network|tren mang|presence|directory|danh ba|\bseed\b|directorio|annuaire|目录|仅本地|ディレクトリ|ローカル|디렉터리|로컬)/],
  ['bootstrap', /(bootstrap|seed node|auto.?discover|peer discovery|tu nhan dien|tu ket noi|may chu moi|node moi|danh sach peer|引导|自动发现|ブートストラップ|シード|부트스트랩|시드)/],
  ['network', /(peer|federat|network|sync|decentral|lien ket|dong bo|mang luoi|ket noi|invite|\bred\b|sincronizar|reseau|synchroniser|网络|节点|同步|ネットワーク|同期|네트워크|동기화)/],
  ['remote', /(public url|remote access|dia chi cong khai|public address|solo.?host|host port|28090|acceso remoto|acces distant|远程访问|公网地址|リモート|公開アドレス|원격|공개 주소)/],
  ['backup', /(backup|restore|export|sao luu|khoi phuc|xuat|respaldo|copia|restaurar|sauvegarde|restaurer|备份|恢复|导出|バックアップ|復元|エクスポート|백업|복원|내보내기)/],
  ['identity', /(identity|key|account id|danh tinh|khoa|tai khoan|hub1_|identidad|clave|cuenta|identite|cle|compte|身份|密钥|账号|アカウント|鍵|アイデンティティ|신원|키|계정)/],
  ['notifications', /(notification|thong bao|bell|badge unread|notificacion|通知|お知らせ|알림)/],
  ['search', /(search|tim kiem|explore|kham pha|trending|buscar|explorar|rechercher|explorer|搜索|发现|検索|探索|검색|탐색)/],
  ['bookmarks', /(bookmark|da luu|saved|guardados|favoris|书签|收藏|ブックマーク|保存|북마크)/],
  ['settings', /(settings|cai dat|language|ngon ngu|password change|doi mat khau|ajustes|idioma|contrasena|parametres|langue|设置|语言|密码|設定|言語|パスワード|설정|언어|비밀번호)/],
  ['setup', /(setup|first run|onboarding|tao hub|create account|dang ky|configurar|crear cuenta|configurer|创建|注册|初期設定|アカウント作成|초기 설정|계정 만들기)/],
  ['dm', /(message|dm|chat|inbox|tin nhan|nhan tin|mensaje|cifrado|chiffr|私信|消息|加密聊天|メッセージ|チャット|메시지|채팅|대화)/],
  ['ai', /(\bai\b|assistant|tro ly|tri tue|provider|api key|asistente|助手|アシスタント|어시스턴트)/],
  ['feedback', /(feedback|gop y|bao loi|bug report|donate|ung ho|comentarios|retour|反馈|建议|フィードバック|피드백)/],
  ['quota', /(quota|gioi han|rate limit|too many requests|limite|cuota|配额|限制|上限|制限|할당량|제한)/],
  ['offline', /(offline|ngoai tuyen|no internet|mat mang|sin conexion|hors ligne|离线|オフライン|오프라인)/],
  ['embeds', /(youtube|tiktok|vimeo|embed|unfurl|link preview|xem truoc lien ket|vista previa|apercu|预览|埋め込み|プレビュー|미리보기)/],
  ['chunked', /(chunk|large file|tep lon|tai len theo manh|upload in parts|fragmento|archivo grande|fichier volumineux|分片|大文件|分割アップロード|大きなファイル|분할|대용량)/],
];

const T = {
  greet: {
    en: 'Hello! I can help you use Community Hub: posting, following people, groups, media, privacy and your Hub network. What would you like to do?',
    vi: 'Xin chào! Mình có thể giúp bạn dùng Community Hub: đăng bài, theo dõi, nhóm, ảnh/video, quyền riêng tư và mạng lưới Hub. Bạn muốn làm gì?',
    zh: '你好！我可以帮你使用 Community Hub：发帖、关注、群组、媒体文件、隐私与 Hub 网络设置。你想了解哪一项？',
    ja: 'こんにちは！Community Hub の使い方（投稿、フォロー、グループ、メディア、プライバシー、ネットワーク設定など）をお手伝いします。何を知りたいですか？',
    ko: '안녕하세요! Community Hub 사용법(게시글, 팔로우, 그룹, 미디어, 개인정보 보호 및 네트워크 설정)을 안내해 드릴게요. 무엇을 도와드릴까요?',
    es: '¡Hola! Puedo ayudarte con Community Hub: publicar, seguir personas, grupos, archivos, privacidad y tu red Hub. ¿Qué te gustaría hacer?',
    fr: 'Bonjour ! Je peux vous aider avec Community Hub : publier, suivre des personnes, groupes, médias, confidentialité et réseau du Hub. Que souhaitez-vous faire ?',
  },
  post: {
    en: 'To post: open Home, type in the box (up to 2000 characters), add #hashtags or media, choose who can see it (Public, Followers or a Group) and press Post. You can edit or delete your own posts from the ⋯ menu. Public posts are signed with your Hub identity and shared with connected peers; deletions are published as tombstones, but copies other Hubs already received cannot be force-erased.',
    vi: 'Để đăng bài: vào Trang chủ, gõ nội dung (tối đa 2000 ký tự), thêm #hashtag hoặc ảnh/video, chọn ai được xem (Công khai, Người theo dõi hoặc Nhóm) rồi bấm Đăng. Bạn có thể sửa/xóa bài của mình ở menu ⋯. Bài công khai được ký bằng danh tính Hub của bạn và chia sẻ với các peer đã kết nối; việc xóa được phát đi dưới dạng "tombstone", nhưng bản sao mà Hub khác đã nhận thì không thể ép xóa.',
    zh: '发帖方法：打开主页，输入内容（最多 2000 字），添加 #标签 或媒体文件，选择可见范围（公开、仅关注者或群组）后点击发布。在 ⋯ 菜单可编辑或删除自己的帖子。公开帖子会用 Hub 身份密钥签名并同步给已连接的节点；删除会发送墓碑记录，但无法强制抹除其他 Hub 已保存的副本。',
    ja: '投稿するには：ホームを開いて入力欄にテキスト（最大 2000 文字）を書き、#タグ やメディアを追加して公開範囲（公開・フォロワーのみ・グループ）を選び、「投稿」を押します。自分の投稿は ⋯ メニューから編集・削除できます。公開投稿は Hub 署名付きで接続済みピアと共有され、削除時はトゥームストーン通知が送られます。',
    ko: '게시하기: 홈에서 내용(최대 2000자)을 입력하고 #해시태그 나 미디어를 첨부한 뒤 공개 범위(공개, 팔로워만, 그룹)를 선택하고 게시를 누르세요. 내 게시물은 ⋯ 메뉴에서 수정/삭제할 수 있으며, 공개 글은 Hub 키로 서명되어 연결된 피어와 공유됩니다.',
    es: 'Para publicar: abre Inicio, escribe hasta 2000 caracteres, añade #etiquetas o archivos, elige quién puede verlo (Público, Seguidores o Grupo) y pulsa Publicar. Puedes editar o eliminar tus publicaciones desde ⋯. Las publicaciones públicas llevan tu firma criptográfica.',
    fr: 'Pour publier : ouvrez Accueil, saisissez votre texte (2000 caractères max), ajoutez des #hashtags ou médias, choisissez la visibilité (Public, Abonnés ou Groupe) et validez. Le menu ⋯ permet de modifier ou supprimer vos publications.',
  },
  follow: {
    en: 'Open a profile and press Follow. Two people who follow each other count as friends. You can also mute or block an account from its profile; blocking is private to your Hub.',
    vi: 'Mở hồ sơ của một người và bấm Theo dõi. Hai người theo dõi lẫn nhau được tính là bạn bè. Bạn cũng có thể tắt tiếng hoặc chặn từ trang hồ sơ; việc chặn chỉ áp dụng riêng trên Hub của bạn.',
    zh: '打开用户资料并点击“关注”。互相关注即成为好友。你也可以在资料页静音或拉黑对方；拉黑仅在你的 Hub 本地生效。',
    ja: 'プロフィールを開いて「フォロー」を押します。相互フォローすると友達として表示されます。ミュートやブロックも同じプロフィールから行え、ブロックは自分の Hub 内のみで保持されます。',
    ko: '상대 프로필을 열어 팔로우를 누르세요. 서로 팔로우하면 친구로 표시됩니다. 프로필에서 음소거하거나 차단할 수도 있으며, 차단 내역은 내 Hub 에만 저장됩니다.',
    es: 'Abre un perfil y pulsa Seguir. Cuando dos personas se siguen mutuamente figuran como amigos. También puedes silenciar o bloquear una cuenta de forma privada en tu Hub.',
    fr: 'Ouvrez un profil et cliquez sur Suivre. Le suivi mutuel vous marque comme amis. Vous pouvez aussi masquer ou bloquer un compte localement sur votre Hub.',
  },
  media: {
    en: 'Use the image/attachment button in the composer. Images, MP4/WebM video, MP3/OGG/WAV/M4A audio, PDF and a few document types are supported (default limit 50 MB). Videos support seeking. Restricted posts keep their media private.',
    vi: 'Dùng nút ảnh/đính kèm trong khung soạn bài. Hỗ trợ ảnh, video MP4/WebM, âm thanh MP3/OGG/WAV/M4A, PDF và một số tài liệu (mặc định tối đa 50 MB). Video có thể tua. Bài đăng hạn chế sẽ giữ media ở chế độ riêng tư.',
    zh: '在发帖框点击附件按钮即可上传图片、MP4/WebM 视频、音频、PDF 及常用文档（默认上限 50 MB）。受限帖子的媒体文件仅限授权用户访问；也可以在“P2P文件”页发起端到端流式分享。',
    ja: '投稿欄の添付ボタンから画像、MP4/WebM 動画、音声、PDF やドキュメントをアップロードできます（既定上限 50 MB）。限定公開の投稿メディアは非公開に保たれ、P2Pファイルページでは署名付きファイル共有も可能です。',
    ko: '작성 상자의 첨부 버튼으로 사진, MP4/WebM 동영상, 오디오, PDF 및 문서를 올릴 수 있습니다(기본 한도 50 MB). 제한된 게시물의 미디어는 비공개로 유지됩니다.',
    es: 'Usa el botón de adjunto en el compositor para subir imágenes, vídeo MP4/WebM, audio, PDF o documentos (límite por defecto de 50 MB). Los archivos de publicaciones privadas no salen del Hub.',
    fr: 'Utilisez le bouton pièce jointe dans l’éditeur pour envoyer images, vidéos MP4/WebM, audio, PDF ou documents (50 Mo max par défaut). Les médias des publications restreintes restent privés.',
  },
  groups: {
    en: 'Groups are communities on this Hub. Open Groups, create one or join an open group. Group posts and files stay on this Hub only (they are not shared with other Hubs). Admins can add members and change roles.',
    vi: 'Nhóm là các cộng đồng trên Hub này. Vào mục Nhóm để tạo nhóm hoặc tham gia nhóm mở. Bài viết và tệp trong nhóm chỉ nằm trên Hub này (không chia sẻ sang Hub khác). Quản trị viên có thể thêm thành viên và đổi vai trò.',
    zh: '群组是运行在当前 Hub 上的社区。进入“群组”即可创建或加入公开群组，私密群组需使用邀请码。群内帖子与文件仅保存在本 Hub，不会向其他 Hub 同步。',
    ja: 'グループはこの Hub 上のコミュニティです。公開グループへの参加や新規作成、招待コードでの非公開グループ参加ができます。グループの投稿とファイルはこの Hub 内だけに保存されます。',
    ko: '그룹은 이 Hub 안의 커뮤니티입니다. 공개 그룹에 가입하거나 새 그룹을 만들고, 초대 코드로 비공개 그룹에 참여할 수 있습니다. 그룹 게시글과 파일은 다른 Hub 로 공유되지 않습니다.',
    es: 'Los grupos son comunidades locales en este Hub. Puedes crear o unirte a grupos abiertos, o usar códigos de invitación en grupos privados. Su contenido nunca se copia a otros Hubs.',
    fr: 'Les groupes sont des communautés locales à ce Hub. Créez un groupe, rejoignez un groupe ouvert ou utilisez un code d’invitation. Les messages et fichiers de groupe restent sur ce Hub.',
  },
  privacy: {
    en: 'Your Hub keeps control of its data: group and followers-only posts stay local on your Hub, while public posts are signed with your Ed25519 key so peers cannot alter them. Direct messages use forward-secure end-to-end encryption (X3DH + Double Ratchet AES-256-GCM with Ed25519 signatures). Open Network settings to switch between Community and Private mode at any time.',
    vi: 'Hub của bạn giữ quyền kiểm soát dữ liệu: bài nhóm và bài chỉ-người-theo-dõi ở lại cục bộ trên Hub của bạn, còn bài công khai được ký bằng khóa Ed25519 nên không ai sửa được. Tin nhắn riêng dùng mã hóa đầu-cuối bảo mật chuyển tiếp (X3DH + Double Ratchet AES-256-GCM kèm chữ ký Ed25519). Bạn có thể chuyển chế độ Mạng cộng đồng hoặc Mạng riêng bất cứ lúc nào.',
    zh: '您的 Hub 始终掌控自己的数据：群组与仅关注者帖子仅留在本地；公开帖子使用 Ed25519 密钥签名防篡改；私信采用前向安全的端到端加密（X3DH + Double Ratchet AES-256-GCM）及本地密文存储。可在“网络”页随时切换公共社区或私有网络。',
    ja: 'データは常に自分の Hub が管理します。グループやフォロワー限定の投稿はローカルに留まり、公開投稿には Ed25519 署名が付きます。ダイレクトメッセージは前方秘匿性を備えた E2E 暗号化（X3DH + Double Ratchet AES-256-GCM）で保護されています。',
    ko: '내 Hub 가 데이터를 직접 통제합니다. 그룹 및 팔로워 전용 글은 로컬에만 저장되며 공개 글은 Ed25519 로 서명됩니다. 다이렉트 메시지는 순방향 비밀성을 갖춘 종단간 암호화(X3DH + Double Ratchet AES-256-GCM)로 보호됩니다.',
    es: 'Tu Hub mantiene el control: las publicaciones de grupos y seguidores permanecen locales y las públicas llevan firma Ed25519. Los mensajes directos usan cifrado de extremo a extremo con secreto hacia adelante (X3DH + Double Ratchet AES-256-GCM).',
    fr: 'Votre Hub garde la maîtrise des données : les publications de groupe et abonnés restent locales, les messages publics sont signés (Ed25519) et les messages privés utilisent un chiffrement de bout en bout à confidentialité persistante (X3DH + Double Ratchet AES-256-GCM).',
  },
  presence: {
    en: "Network shows whether your Hub is 'On the network' (listed in the directory with a small signed card) or 'Local only' (not listed: you can still use everything, and nothing is shared in bulk). Use the search in Network to find people by name or account ID; their profile is fetched on demand. Turn presence off in Network to stay local only.",
    vi: "Mục Mạng lưới cho biết Hub của bạn đang 'Trên mạng' (được liệt kê trong danh bạ bằng một thẻ nhỏ có chữ ký) hay 'Chỉ cục bộ' (không được liệt kê: bạn vẫn dùng đầy đủ và không có gì bị chia sẻ hàng loạt). Dùng ô tìm kiếm trong Mạng lưới để tìm người theo tên hoặc mã tài khoản; hồ sơ được lấy theo yêu cầu. Tắt Presence trong Mạng lưới để chỉ chạy cục bộ.",
    zh: '“网络”页显示本 Hub 是否加入公共网络或处于“仅本地”状态。在网络模式下可以按名称或账号 ID 搜索其他用户并按需获取资料；切换到私有模式即可清除公共目录登记。',
    ja: '「ネットワーク」では Hub が公開ネットワークに登録済みかローカル専用かを確認できます。検索で名前やアカウント ID からユーザーを探せ、パブリック参加をオフにすればディレクトリ登録を解除できます。',
    ko: '네트워크 화면에서 Hub 가 공개 디렉터리에 등록되었는지, 로컬 전용인지 확인할 수 있습니다. 이름이나 계정 ID로 사용자를 찾아 프로필을 즉시 불러올 수 있습니다.',
    es: 'En Red puedes ver si tu Hub está visible en el directorio público o en modo local/privado. Puedes buscar personas por nombre o ID y desactivar la red pública cuando quieras.',
    fr: 'La page Réseau indique si votre Hub est visible sur l’annuaire public ou en mode privé/local. Vous pouvez rechercher des profils à la demande et désactiver l’inscription publique à tout moment.',
  },
  bootstrap: {
    en: 'Community Hub uses automatic bootstrap discovery. On first start it creates and stores a local Peer ID, contacts the built-in CANNOI seed service, publishes its reachable P2P address when available, receives known peer addresses, and retries connections in the background. You do not need to enter seed URLs, Peer IDs, ports or tokens. NAT or restrictive firewalls may require relay support.',
    vi: 'Community Hub tự động khám phá bootstrap. Khi khởi động lần đầu, ứng dụng tạo và lưu Peer ID cục bộ, liên hệ seed CANNOI tích hợp, công bố địa chỉ P2P có thể truy cập khi đủ điều kiện, nhận danh sách peer và tự thử kết nối lại nền. Bạn không cần nhập seed URL, Peer ID, port hay token. NAT hoặc tường lửa hạn chế có thể cần relay.',
    zh: 'Community Hub 默认开启自动引导发现：首次启动自动生成并持久化本地 Peer ID，自动向 CANNOI 种子发现并交换已签名节点地址（PEX）并在后台重连。普通用户无需填写种子 URL 或端口。',
    ja: 'Community Hub は自動ブートストラップ探索を備えています。初回起動時にローカル Peer ID を生成・保存し、内蔵の CANNOI シードと PEX 経由で署名済みピアを自動発見・再接続するため、手入力は不要です。',
    ko: 'Community Hub 는 자동 부트스트랩 탐색을 사용합니다. 첫 실행 시 로컬 Peer ID를 생성·저장하고 내장 CANNOI 시드와 PEX 로 서명된 피어를 자동 탐색·재연결하므로 별도 입력이 필요 없습니다.',
    es: 'Community Hub descubre nodos automáticamente al iniciar: crea su Peer ID local, consulta las semillas integradas e intercambia direcciones firmadas (PEX) en segundo plano sin configuración manual.',
    fr: 'Community Hub assure la découverte bootstrap automatiquement : génération du Peer ID local, contact des nœuds d’amorçage intégrés et échange de pairs signés (PEX) en arrière-plan sans configuration manuelle.',
  },
  network: {
    en: 'Community Hub is designed for zero-configuration networking: built-in bootstrap discovery and automatic peer exchange run in the background. Check "Join public Network" for zero-config community mode, or uncheck it to configure friend Hubs in a private network.',
    vi: 'Community Hub được thiết kế để tự cấu hình mạng: bootstrap tích hợp và trao đổi peer tự chạy nền. Giữ bật "Tham gia mạng công khai" để tự động kết nối, hoặc bỏ chọn để cấu hình danh sách Hub bạn bè trong mạng riêng.',
    zh: 'Community Hub 采用零配置网络设计：勾选“加入公共网络”即可自动加入社区并隐藏繁琐参数；取消勾选即可进入清晰的私有网络设置页面填写好友 Hub 地址。',
    ja: 'Community Hub はゼロ設定ネットワーク向けに設計されています。「パブリックネットワークに参加」をオンにすれば自動接続され、オフにすると友人 Hub を指定するプライベート設定が開きます。',
    ko: 'Community Hub 는 무설정 P2P 네트워킹을 제공합니다. "공개 네트워크 참여"를 켜면 자동 연결되며, 해제하면 친구 Hub 를 추가해 비공개 네트워크를 구성할 수 있습니다.',
    es: 'Community Hub está pensado para funcionar sin configuración: activa "Unirse a la red pública" para conectarte automáticamente o desactívala para configurar tu círculo privado de Hubs.',
    fr: 'Community Hub fonctionne sans configuration : cochez « Rejoindre le réseau public » pour une connexion automatique, ou décochez-le pour configurer vos Hubs amis en réseau privé.',
  },
  backup: {
    en: 'Back up the whole data folder, or download a ZIP backup in Settings (also via: node scripts/backup.js <folder>). Keep backups private because your encrypted identity keys stay protected by your passphrase.',
    vi: 'Hãy sao lưu toàn bộ thư mục dữ liệu, hoặc tải bản sao lưu ZIP trong Cài đặt (hoặc chạy: node scripts/backup.js <thư mục>). Hãy bảo quản cẩn thận vì bản sao lưu chứa khóa danh tính của bạn.',
    zh: '可在“设置”中下载完整 ZIP 备份，或运行 node scripts/backup.js <目录>。备份内含您的身份密钥与数据库，请妥善保管；可在全新 Hub 的安装引导页直接通过 ZIP 恢复。',
    ja: '設定画面から完全な ZIP バックアップをダウンロードするか、`node scripts/backup.js <フォルダ>` を実行できます。バックアップには暗号化された鍵が含まれるため安全に保管してください。',
    ko: '설정에서 전체 ZIP 백업을 다운로드하거나 `node scripts/backup.js <폴더>` 를 실행하세요. 암호화된 신원 키가 포함되므로 안전하게 보관하고 새 Hub 초기 화면에서 복원할 수 있습니다.',
    es: 'Descarga una copia completa en ZIP desde Ajustes (o ejecuta `node scripts/backup.js <carpeta>`). Guarda el ZIP en un lugar seguro; podrás restaurarlo al iniciar un Hub nuevo.',
    fr: 'Téléchargez une sauvegarde ZIP complète dans Paramètres (ou exécutez `node scripts/backup.js <dossier>`). Conservez-la en lieu sûr ; elle permet de restaurer votre Hub complet.',
  },
  identity: {
    en: 'Your account ID (hub1_…) is derived from a cryptographic key stored on this Hub, not from your IP address, so it stays the same if your address changes. Export the key in Settings and keep it safe.',
    vi: 'Mã tài khoản (hub1_…) được tạo từ khóa mật mã lưu trên Hub này, không phụ thuộc địa chỉ IP, nên không đổi khi địa chỉ thay đổi. Hãy xuất khóa trong Cài đặt và cất giữ cẩn thận.',
    zh: '您的账号 ID（hub1_…）由本地密码学身份密钥派生，与 IP 地址无关，更换域名或 IP 也不会改变。请在“设置”中导出身份密钥备份。',
    ja: 'アカウント ID（hub1_…）は IP アドレスではなく暗号鍵から生成されるため、アドレスが変わっても維持されます。設定から暗号化済みキーをエクスポートして安全に保管してください。',
    ko: '계정 ID(hub1_…)는 IP 가 아닌 암호화 신원 키에서 파생되므로 주소가 바뀌어도 유지됩니다. 설정에서 키 파일을 내보내 안전하게 보관하세요.',
    es: 'Tu ID de cuenta (hub1_…) se deriva de tu clave criptográfica y no de tu IP, por lo que no cambia si cambias de servidor. Exporta tu clave en Ajustes y guárdala segura.',
    fr: 'Votre identifiant (hub1_…) provient de votre clé cryptographique et non de votre adresse IP. Exportez votre clé chiffrée dans Paramètres pour la mettre en sécurité.',
  },
  dm: {
    en: 'Direct messages use forward-secure end-to-end encryption (X3DH + Double Ratchet AES-256-GCM with Ed25519 signatures) on this Hub and across connected Hubs. Open Messages to start a conversation.',
    vi: 'Tin nhắn riêng dùng mã hóa đầu-cuối bảo mật chuyển tiếp (X3DH + Double Ratchet AES-256-GCM kèm chữ ký Ed25519) cho tài khoản trên Hub này và giữa các Hub đã kết nối. Hãy mở mục Tin nhắn để bắt đầu trò chuyện.',
    zh: '私信支持本节点及跨节点通信，采用前向安全端到端加密（X3DH + Double Ratchet AES-256-GCM 与 Ed25519 签名），消息内容在数据库亦以密文存储。打开“私信”即可发起对话。',
    ja: 'ダイレクトメッセージは同一 Hub・接続済み Hub 間で前方秘匿性のある E2E 暗号化（X3DH + Double Ratchet AES-256-GCM＋Ed25519 署名）を利用します。「メッセージ」から会話を始められます。',
    ko: '다이렉트 메시지는 이 Hub 및 연결된 Hub 간에 순방향 비밀성 종단간 암호화(X3DH + Double Ratchet AES-256-GCM 및 Ed25519 서명)를 제공합니다. 메시지 탭에서 대화를 시작하세요.',
    es: 'Los mensajes directos ofrecen cifrado de extremo a extremo con secreto hacia adelante (X3DH + Double Ratchet AES-256-GCM y firma Ed25519) dentro del Hub y entre Hubs conectados.',
    fr: 'Les messages privés utilisent un chiffrement de bout en bout à confidentialité persistante (X3DH + Double Ratchet AES-256-GCM et signatures Ed25519) entre utilisateurs locaux et Hubs fédérés.',
  },
  ai: {
    en: 'I am the built-in helper. Without an AI model configured I answer from local help topics in 7 languages. The Hub owner can connect any OpenAI-compatible model via AI_BASE_URL and AI_MODEL for rewriting and free-form answers.',
    vi: 'Mình là trợ lý tích hợp. Khi chưa cấu hình mô hình AI, mình trả lời ngoại tuyến theo chủ đề trợ giúp với 7 ngôn ngữ. Chủ Hub có thể kết nối mô hình tương thích OpenAI qua AI_BASE_URL và AI_MODEL.',
    zh: '我是内置助手。即使未配置外部 AI，也可在离线状态下以 7 种语言解答社区操作问题；Hub 所有者配置 OpenAI 兼容模型后还可解锁润色、翻译和自由问答。',
    ja: '私は内蔵アシスタントです。外部 AI モデル未設定でも 7 言語でオフラインヘルプに回答でき、管理者が OpenAI 互換モデルを設定すれば文章改善や翻訳も利用できます。',
    ko: '저는 내장 어시스턴트입니다. 외부 AI 모델 없이도 7개 언어로 오프라인 도움말을 제공하며, 소유자가 OpenAI 호환 모델을 연결하면 번역·글쓰기 보조도 사용할 수 있습니다.',
    es: 'Soy el asistente integrado. Sin un modelo externo respondo sin conexión en 7 idiomas sobre las funciones del Hub; el propietario puede conectar un modelo compatible con OpenAI para traducción y redacción.',
    fr: 'Je suis l’assistant intégré. Sans modèle externe, je réponds hors ligne dans 7 langues ; le propriétaire peut connecter un modèle compatible OpenAI pour la rédaction et la traduction.',
  },
  thanks: {
    en: 'You are welcome! Ask anytime about posting, network, privacy, or your identity key.',
    vi: 'Không có gì! Bạn cứ hỏi về đăng bài, mạng lưới, quyền riêng tư hoặc khóa danh tính nhé.',
    zh: '不客气！随时询问发帖、网络、隐私安全或密钥备份问题。',
    ja: 'どういたしまして！投稿、ネットワーク、プライバシー、鍵管理についていつでも聞いてください。',
    ko: '천만에요! 게시물, 네트워크, 개인정보 보호, 신원 키에 대해 언제든 물어보세요.',
    es: '¡De nada! Pregunta cuando quieras sobre publicaciones, red, privacidad o tu clave.',
    fr: 'Avec plaisir ! Posez vos questions à tout moment sur les publications, le réseau, la confidentialité ou vos clés.',
  },
  edit_delete: {
    en: 'Open the ⋯ menu on your own post to edit or delete. Deletes publish a tombstone to peers; copies already stored elsewhere cannot be force-removed.',
    vi: 'Mở menu ⋯ trên bài của bạn để sửa hoặc xóa. Xóa sẽ phát tombstone tới peer; bản sao đã lưu ở Hub khác không thể ép xóa.',
    zh: '点击自己帖子右上角的 ⋯ 菜单即可编辑或删除。删除会向节点广播墓碑通知。',
    ja: '自分の投稿の ⋯ メニューから編集・削除ができます。削除時はピアへトゥームストーンが送信されます。',
    ko: '내 게시물의 ⋯ 메뉴에서 수정하거나 삭제할 수 있습니다. 삭제 시 피어들에게 삭제 기록이 전파됩니다.',
    es: 'Abre el menú ⋯ en tu publicación para editarla o eliminarla. Al eliminarla se envía un aviso a los nodos conectados.',
    fr: 'Ouvrez le menu ⋯ de votre publication pour la modifier ou la supprimer. La suppression diffuse un avis aux pairs.',
  },
  remote: {
    en: 'Your Hub public address is under Network (owner). Prefer setting PUBLIC_URL or an override; SoloHost host port defaults to 28090, not container 8080.',
    vi: 'Địa chỉ công khai của Hub nằm trong Mạng lưới (chủ Hub). Nên đặt PUBLIC_URL hoặc ghi đè; cổng SoloHost mặc định 28090, không phải 8080 trong container.',
    zh: 'Hub 所有者可在网络配置或通过 PUBLIC_URL 设置公网访问地址；SoloHost 默认映射端口为 28090。',
    ja: '公開アドレスは「ネットワーク」設定または環境変数 PUBLIC_URL で設定できます（SoloHost の既定ホストポートは 28090）。',
    ko: 'Hub 공개 주소는 네트워크 설정 또는 PUBLIC_URL 로 지정할 수 있으며, SoloHost 기본 호스트 포트는 28090 입니다.',
    es: 'La dirección pública del Hub puede configurarse con PUBLIC_URL o desde Red (solo propietario); en SoloHost el puerto por defecto es 28090.',
    fr: 'L’adresse publique du Hub se configure dans Réseau (propriétaire) ou via PUBLIC_URL (port SoloHost 28090 par défaut).',
  },
  notifications: {
    en: 'Open Notifications from the nav to see follows, replies and reactions. Unread counts refresh in the background.',
    vi: 'Vào Thông báo trên thanh điều hướng để xem theo dõi, trả lời và cảm xúc. Số chưa đọc được làm mới nền.',
    zh: '打开导航栏的“通知”即可查看关注、回复与点赞动态，未读数会在后台自动刷新。',
    ja: 'ナビの「通知」からフォロー・返信・いいねを確認できます。未読件数は自動更新されます。',
    ko: '탐색 메뉴의 알림에서 팔로우, 답글, 좋아요 소식을 확인할 수 있으며 읽지 않은 수는 백그라운드에서 새로고침됩니다.',
    es: 'Abre Notificaciones para ver nuevos seguidores, respuestas y me gusta; el contador se actualiza en segundo plano.',
    fr: 'Ouvrez Notifications pour suivre abonnements, réponses et mentions J’aime ; le compteur s’actualise automatiquement.',
  },
  search: {
    en: 'Use Explore or the search box to find people, posts and #tags. Network search finds signed public posts across connected Hubs.',
    vi: 'Dùng Khám phá hoặc ô tìm kiếm để tìm người, bài và #tag. Tìm kiếm Mạng lưới tìm bài công khai trên các Hub đã kết nối.',
    zh: '使用“发现”或搜索栏查找用户、帖子和 #标签；切换到“P2P全网”可搜索全网已连接的公开内容。',
    ja: '「探索」や検索ボックスでユーザー・投稿・#タグを探せます。「P2Pネットワーク」タブでは接続済み Hub 全体を検索できます。',
    ko: '탐색 또는 검색창에서 사람, 글, #태그를 검색하세요. 네트워크 탭에서는 연결된 전체 Hub 의 공개 글을 검색할 수 있습니다.',
    es: 'Usa Explorar o el buscador para encontrar personas, publicaciones y #etiquetas en este Hub o en toda la red P2P.',
    fr: 'Utilisez Explorer ou la recherche pour trouver comptes, publications et #hashtags sur ce Hub ou sur le réseau P2P.',
  },
  bookmarks: {
    en: 'Save a post with the bookmark control, then open Bookmarks under More to find it later. Bookmarks stay on this Hub only.',
    vi: 'Lưu bài bằng nút đánh dấu, rồi mở Đã lưu trong menu Thêm. Dấu trang chỉ nằm trên Hub này.',
    zh: '点击帖子收藏按钮即可保存，在“更多 → 书签”中查看；书签仅保存在本地 Hub。',
    ja: '投稿のブックマークボタンで保存し、「その他 → ブックマーク」から見返せます。保存データはローカルのみに保持されます。',
    ko: '게시물의 북마크 버튼을 눌러 저장한 뒤 더보기 → 북마크에서 확인하세요. 북마크는 내 Hub 에만 보관됩니다.',
    es: 'Guarda publicaciones con el icono de marcador y encuéntralas luego en Más → Guardados (privados en tu Hub).',
    fr: 'Enregistrez une publication avec le signet puis retrouvez-la dans Plus → Favoris (stockés localement uniquement).',
  },
  settings: {
    en: 'Settings let you change language (7 languages), profile, password, 2FA, and export your identity key. AI provider settings are under Assistant → AI Settings (owner only).',
    vi: 'Cài đặt cho phép đổi ngôn ngữ (7 ngôn ngữ), hồ sơ, mật khẩu, 2FA và xuất khóa danh tính. Provider AI nằm trong Trợ lý → Cài đặt AI (chỉ chủ Hub).',
    zh: '在“设置”可切换 7 种语言、修改资料与密码并导出身份密钥；AI 模型设置位于“助手 → AI 设置”（仅所有者可见）。',
    ja: '「設定」では 7 言語の切り替え、プロフィール、パスワード、鍵エクスポートを変更できます。AI 設定は「アシスタント → AI設定」にあります。',
    ko: '설정에서 7개 언어 전환, 프로필, 비밀번호, 신원 키 내보내기를 할 수 있으며, AI 설정은 어시스턴트 → AI 설정(소유자 전용)에 있습니다.',
    es: 'En Ajustes puedes cambiar entre 7 idiomas, editar tu perfil, contraseña y exportar tu clave; la configuración de IA está en Asistente → Ajustes de IA.',
    fr: 'Paramètres permet de choisir parmi 7 langues, modifier votre profil, mot de passe et exporter votre clé ; l’IA se règle dans Assistant → Paramètres IA.',
  },
  setup: {
    en: 'First launch is two steps: (1) create the owner account, (2) optionally connect to the network with the label "default" or an invite URL. You can skip network and change it later under Network.',
    vi: 'Lần đầu có hai bước: (1) tạo tài khoản chủ, (2) tùy chọn kết nối mạng với nhãn "default" hoặc URL mời. Có thể bỏ qua mạng và đổi sau trong Mạng lưới.',
    zh: '首次安装仅需两步：（1）创建所有者账号并生成密码学身份密钥；（2）选择加入公共社区网络或跳过，后续随时可在“网络”页调整。',
    ja: '初回セットアップは2ステップです：（1）所有者アカウントを作成、（2）パブリックネットワークへ接続（またはスキップして後で設定）。',
    ko: '초기 설정은 두 단계입니다: (1) 소유자 계정 생성, (2) 공개 네트워크 연결(또는 건너뛰고 나중에 네트워크 탭에서 변경).',
    es: 'La configuración inicial consta de dos pasos: (1) crear la cuenta propietaria y (2) conectar con la red pública (o omitirlo y cambiarlo después en Red).',
    fr: 'La configuration initiale comporte deux étapes : (1) créer le compte propriétaire, (2) rejoindre le réseau ou passer pour configurer plus tard dans Réseau.',
  },
  feedback: {
    en: 'Community Hub is preconfigured for the CANNOI Feedback Hub — no Hub ID, URL, or token needs to be entered. You must be signed in to submit feedback in Assistant → Feedback.',
    vi: 'Community Hub đã tích hợp sẵn CANNOI Feedback Hub — người dùng không cần nhập Hub ID, URL hay token. Bạn cần đăng nhập để gửi góp ý tại Trợ lý → Góp ý.',
    zh: 'Community Hub 已预置 CANNOI 反馈中心，无需填写 Hub ID 或令牌。登录后即可在“助手 → 反馈”提交建议或问题报告。',
    ja: 'Community Hub は CANNOI フィードバックハブに接続済みで、Hub ID やトークンの入力は不要です。ログイン後に「アシスタント → フィードバック」から送信できます。',
    ko: 'Community Hub 는 CANNOI 피드백 허브와 연동되어 있어 Hub ID 나 토큰을 입력할 필요가 없습니다. 로그인 후 어시스턴트 → 피드백에서 의견을 보낼 수 있습니다.',
    es: 'Community Hub incluye conexión preconfigurada con Feedback Hub sin tener que introducir ID ni token. Inicia sesión para enviar sugerencias en Asistente → Comentarios.',
    fr: 'Community Hub est préconfiguré pour CANNOI Feedback Hub sans aucun identifiant ni jeton à saisir. Connectez-vous pour envoyer vos retours depuis Assistant → Retours.',
  },
  quota: {
    en: 'External AI replies are limited per user per day so the Hub stays fair offline-first. When the quota is reached you still get the built-in offline guide.',
    vi: 'Trả lời AI ngoài bị giới hạn theo ngày cho mỗi người để Hub ưu tiên offline. Hết hạn mức vẫn còn hướng dẫn tích hợp.',
    zh: '外部 AI 回复设有每日配额限制；达到上限后仍可继续免费使用本地离线助手。',
    ja: '外部 AI の利用にはユーザーごとの日次上限があり、上限に達しても内蔵オフラインヘルプが利用できます。',
    ko: '외부 AI 응답은 일일 할당량이 적용되며, 한도 초과 시에도 내장 오프라인 도우미를 계속 이용할 수 있습니다.',
    es: 'Las respuestas de IA externa tienen un límite diario por usuario; al alcanzarlo sigue disponible la ayuda sin conexión.',
    fr: 'Les réponses IA externes sont limitées par jour ; une fois le quota atteint, l’aide hors ligne reste disponible.',
  },
  embeds: {
    en: 'Paste a YouTube or Vimeo link in a post to show a safe embedded player. Other links get a privacy-preserving preview (no private-network fetches).',
    vi: 'Dán link YouTube hoặc Vimeo trong bài để hiện trình phát an toàn. Link khác được xem trước có bảo vệ (không gọi mạng nội bộ).',
    zh: '在帖子中粘贴 YouTube 或 Vimeo 链接可安全嵌入播放器；其他网页链接提供保护隐私的预览卡片。',
    ja: 'YouTube や Vimeo のリンクを貼ると安全な埋め込みプレーヤーが表示され、その他はプライバシー保護されたリンクプレビューになります。',
    ko: '게시물에 YouTube 나 Vimeo 링크를 넣으면 안전한 플레이어가 표시되며, 일반 링크는 보호된 미리보기를 제공합니다.',
    es: 'Pega un enlace de YouTube o Vimeo para mostrar un reproductor seguro; el resto genera una vista previa respetuosa con la privacidad.',
    fr: 'Collez un lien YouTube ou Vimeo pour afficher un lecteur sécurisé ; les autres liens affichent un aperçu respectueux de la vie privée.',
  },
  chunked: {
    en: 'Large files can be uploaded in 5 MiB parts via media sessions (create session → upload chunks → complete). Small files still use a single upload.',
    vi: 'Tệp lớn có thể tải theo mảnh 5 MiB (tạo phiên → gửi mảnh → hoàn tất). Tệp nhỏ vẫn tải một lần.',
    zh: '大文件支持 5 MiB 分片上传（创建会话 → 上传分片 → 合并完成），小文件则直接单次上传。',
    ja: '大容量ファイルは 5 MiB チャンクで分割アップロードでき、小さなファイルは通常の一括アップロードが使われます。',
    ko: '대용량 파일은 5 MiB 청크로 분할 업로드하며, 작은 파일은 단일 업로드로 처리됩니다.',
    es: 'Los archivos grandes se suben automáticamente en fragmentos de 5 MiB mediante sesiones de medios.',
    fr: 'Les fichiers volumineux sont envoyés automatiquement par morceaux de 5 Mio via les sessions multimédias.',
  },
  offline: {
    en: 'The Hub keeps working offline for composing posts (outbox) and local help. Federation and external AI need connectivity.',
    vi: 'Hub vẫn soạn bài (outbox) và trợ giúp cục bộ khi offline. Federation và AI ngoài cần mạng.',
    zh: '即使在离线状态，仍可草拟发帖（自动暂存待发队列）并使用离线助手，联网后自动同步。',
    ja: 'オフライン中でも下書き投稿（送信トレイ）とローカルヘルプが動作し、オンライン復帰時に同期されます。',
    ko: '오프라인 상태에서도 게시글 예약 전송(발신함)과 로컬 도우미는 계속 동작하며, 네트워크 연결 시 자동 전송됩니다.',
    es: 'El Hub funciona sin conexión para redactar publicaciones (bandeja de salida) y consultar la ayuda local.',
    fr: 'Le Hub continue de fonctionner hors ligne pour rédiger des publications (boîte d’envoi) et consulter l’aide locale.',
  },
  fallback: {
    en: 'I can help with: posting, following, groups, media, privacy, the Hub network, backup and your identity. Try asking about one of these. (Free-form AI answers need a model configured by the Hub owner.)',
    vi: 'Mình có thể giúp về: đăng bài, theo dõi, nhóm, ảnh/video, quyền riêng tư, mạng lưới Hub, sao lưu và danh tính. Hãy hỏi về một trong các mục này. (Trả lời tự do bằng AI cần chủ Hub cấu hình mô hình.)',
    zh: '我可以协助了解：发帖、关注、群组、文件传输、隐私与端到端加密、P2P 网络、备份恢复及身份密钥。如需自由 AI 对话，请联系 Hub 所有者配置模型。',
    ja: '投稿、フォロー、グループ、ファイル共有、プライバシー、P2P ネットワーク、バックアップ、鍵管理についてお手伝いできます。いずれかの話題でお尋ねください。',
    ko: '게시글, 팔로우, 그룹, 파일 공유, 개인정보 보호, P2P 네트워크, 백업, 신원 키에 대해 도와드릴 수 있습니다. 궁금한 주제를 질문해 주세요.',
    es: 'Puedo ayudarte con publicaciones, seguidores, grupos, archivos P2P, privacidad, red del Hub, copias de seguridad y claves. Pregúntame sobre cualquiera de esos temas.',
    fr: 'Je peux vous aider pour : publications, abonnements, groupes, fichiers P2P, confidentialité, réseau du Hub, sauvegarde et identité. Posez votre question sur l’un de ces sujets.',
  },
  unavailable: {
    en: 'The AI model is not reachable right now. Here is what I can say from my built-in help:',
    vi: 'Hiện chưa kết nối được mô hình AI. Đây là phần trợ giúp có sẵn của mình:',
    zh: '当前无法连接到外部 AI 模型。以下来自本地内置帮助信息：',
    ja: '現在 AI モデルに接続できません。内蔵ヘルプからの回答はこちらです：',
    ko: '현재 외부 AI 모델에 연결할 수 없습니다. 내장 도움말 안내를 전해 드립니다:',
    es: 'No se puede conectar con el modelo de IA ahora. Aquí tienes la ayuda integrada:',
    fr: 'Le modèle IA est injoignable pour le moment. Voici l’aide intégrée correspondante :',
  },
  noai: {
    en: 'This needs an AI model, which the Hub owner has not configured.',
    vi: 'Tính năng này cần mô hình AI nhưng chủ Hub chưa cấu hình.',
    zh: '此功能需要外部 AI 模型，Hub 所有者尚未配置。',
    ja: 'この機能には AI モデルが必要ですが、Hub 所有者がまだ設定していません。',
    ko: '이 기능은 외부 AI 모델이 필요하지만 Hub 소유자가 아직 설정하지 않았습니다.',
    es: 'Esta función requiere un modelo de IA que el propietario del Hub aún no ha configurado.',
    fr: 'Cette fonctionnalité nécessite un modèle IA qui n’a pas encore été configuré par le propriétaire du Hub.',
  },
};

function localReply(message, lang) {
  const n = norm(message);
  const resolved = SUPPORTED_LANGS.has(lang) ? lang : 'en';
  for (const [k, re] of INTENTS) {
    if (re.test(n) || re.test(String(message || '').toLowerCase())) {
      return T[k][resolved] || T[k].en;
    }
  }
  return T.fallback[resolved] || T.fallback.en;
}

function callModel(cfg, messages) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(cfg.baseUrl + '/chat/completions'); } catch { return reject(new Error('bad_ai_url')); }
    if (!/^https?:$/.test(u.protocol)) return reject(new Error('bad_ai_url'));
    const body = Buffer.from(JSON.stringify({ model: cfg.model, messages, max_tokens: 700, temperature: 0.4 }));
    const headers = { 'Content-Type': 'application/json', 'Content-Length': body.length };
    if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', headers, timeout: cfg.timeoutMs }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n > 512 * 1024) res.destroy(new Error('ai_response_too_large')); else chunks.push(c); });
      res.on('end', () => {
        try {
          if (res.statusCode >= 300) return reject(new Error('ai_http_' + res.statusCode));
          const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const t = j.choices?.[0]?.message?.content;
          if (typeof t !== 'string' || !t.trim()) return reject(new Error('ai_empty'));
          resolve(t.trim().slice(0, 6000));
        } catch { reject(new Error('ai_bad_response')); }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('ai_timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

const LANG_LABEL = { en: 'English', vi: 'Vietnamese', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', es: 'Spanish', fr: 'French' };
const systemPrompt = (lang) => `You are the built-in assistant of "Community Hub", a lightweight self-hosted social network. Reply in the SAME language as the user's latest message (English, Vietnamese, Chinese, Japanese, Korean, Spanish, or French; default ${LANG_LABEL[lang] || 'English'}). Be concise, friendly and practical. Never ask for passwords, private keys or recovery files. Be truthful about capabilities: direct messages use forward-secure end-to-end encryption (X3DH + Double Ratchet AES-256-GCM), while group and followers-only posts stay local on this Hub and are not shared with other Hubs. Public address uses SoloHost host port (default mapping 28090), not container 8080. Assistant is in the main nav tab, not a floating widget.\n\n${appKnowledge.prompt(lang)}`;

const STOP = new Set('the and for with that this from have are was were you your our not but can will just about into over very các và của cho với một những trong được không này khi là có để'.split(' '));
function localHashtags(text) {
  const counts = new Map();
  for (const w of norm(text).split(/[^a-z0-9]+/)) if (w.length >= 4 && !STOP.has(w)) counts.set(w, (counts.get(w) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).slice(0, 5).map(([w]) => '#' + w);
}

module.exports = { detectLang, localReply, callModel, systemPrompt, localHashtags, T, SUPPORTED_LANGS };
