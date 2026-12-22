// Sri Lanka's 25 districts, and the larger towns in each, so a customer's city can be matched to a
// district for delivery fees. A shop outside Sri Lanka simply doesn't use district fees.
const DISTRICTS = {
  Colombo: ["colombo", "dehiwala", "mount lavinia", "moratuwa", "kotte", "sri jayawardenepura", "nugegoda", "maharagama", "kaduwela", "battaramulla", "rajagiriya", "malabe", "homagama", "kesbewa", "piliyandala", "boralesgamuwa", "kottawa", "padukka", "avissawella", "wellampitiya", "kolonnawa", "angoda", "pannipitiya", "athurugiriya", "ratmalana", "wattala"],
  Gampaha: ["gampaha", "negombo", "ja-ela", "ja ela", "kadawatha", "kiribathgoda", "kelaniya", "ragama", "minuwangoda", "divulapitiya", "nittambuwa", "veyangoda", "mirigama", "katunayake", "seeduwa", "kandana", "dompe", "biyagama", "wattala"],
  Kalutara: ["kalutara", "panadura", "horana", "beruwala", "aluthgama", "bandaragama", "matugama", "wadduwa", "ingiriya", "agalawatte"],
  Kandy: ["kandy", "peradeniya", "katugastota", "gampola", "nawalapitiya", "kundasale", "digana", "akurana", "pilimathalawa", "kadugannawa", "wattegama", "galagedara"],
  Matale: ["matale", "dambulla", "sigiriya", "galewela", "ukuwela", "rattota", "naula"],
  "Nuwara Eliya": ["nuwara eliya", "hatton", "talawakele", "nanu oya", "ginigathhena", "maskeliya", "walapane", "ragala"],
  Galle: ["galle", "ambalangoda", "hikkaduwa", "elpitiya", "baddegama", "karapitiya", "bentota", "unawatuna", "koggala", "ahangama"],
  Matara: ["matara", "weligama", "akuressa", "dikwella", "kamburupitiya", "hakmana", "deniyaya", "mirissa"],
  Hambantota: ["hambantota", "tangalle", "tissamaharama", "ambalantota", "beliatta", "weerawila", "sooriyawewa"],
  Jaffna: ["jaffna", "chavakachcheri", "point pedro", "nallur", "kopay", "valvettithurai", "kayts"],
  Kilinochchi: ["kilinochchi", "paranthan", "pallai"],
  Mannar: ["mannar", "murunkan", "madhu"],
  Vavuniya: ["vavuniya", "cheddikulam", "nedunkeni"],
  Mullaitivu: ["mullaitivu", "puthukudiyiruppu", "oddusuddan"],
  Batticaloa: ["batticaloa", "kattankudy", "eravur", "valaichchenai", "kaluwanchikudy"],
  Ampara: ["ampara", "kalmunai", "akkaraipattu", "sammanthurai", "pottuvil", "dehiattakandiya", "uhana"],
  Trincomalee: ["trincomalee", "kinniya", "kantale", "mutur", "nilaveli"],
  Kurunegala: ["kurunegala", "kuliyapitiya", "pannala", "narammala", "polgahawela", "mawathagama", "wariyapola", "nikaweratiya", "alawwa", "giriulla", "ibbagamuwa", "maho"],
  Puttalam: ["puttalam", "chilaw", "wennappuwa", "marawila", "nattandiya", "anamaduwa", "kalpitiya", "dankotuwa"],
  Anuradhapura: ["anuradhapura", "kekirawa", "medawachchiya", "tambuttegama", "eppawala", "habarana", "mihintale", "galenbindunuwewa"],
  Polonnaruwa: ["polonnaruwa", "kaduruwela", "hingurakgoda", "medirigiriya", "dimbulagala"],
  Badulla: ["badulla", "bandarawela", "haputale", "welimada", "mahiyanganaya", "ella", "passara", "hali ela", "diyatalawa"],
  Monaragala: ["monaragala", "wellawaya", "buttala", "bibile", "kataragama", "siyambalanduwa"],
  Ratnapura: ["ratnapura", "embilipitiya", "balangoda", "pelmadulla", "eheliyagoda", "kuruwita", "kahawatta", "kalawana"],
  Kegalle: ["kegalle", "mawanella", "warakapola", "rambukkana", "yatiyantota", "ruwanwella", "dehiowita", "deraniyagala"],
};
const NAMES = Object.keys(DISTRICTS);
// "Kandy", "kandy district", "Peradeniya" -> "Kandy"; unknown -> null
function districtOf(...texts) {
  for (const raw of texts) {
    const t = String(raw || "").toLowerCase().replace(/district/g, " ").replace(/[^a-z\s-]/g, " ").replace(/\s+/g, " ").trim();
    if (!t) continue;
    const exact = NAMES.find((d) => d.toLowerCase() === t);
    if (exact) return exact;
    for (const [d, towns] of Object.entries(DISTRICTS)) if (towns.some((x) => (" " + t + " ").includes(" " + x + " "))) return d;
    const loose = NAMES.find((d) => (" " + t + " ").includes(" " + d.toLowerCase() + " "));
    if (loose) return loose;
  }
  return null;
}
module.exports = { DISTRICTS, NAMES, districtOf };
