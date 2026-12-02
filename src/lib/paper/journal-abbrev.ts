/**
 * Deterministic academic journal & conference abbreviation (ISO 4 / LTWA +
 * curated venue overrides).
 *
 * Used strictly at display/search time so the authoritative `publication`
 * field in the catalog stays untouched for EasyScholar lookups and exports.
 */

/**
 * Curated canonical abbreviations for high-frequency journals and top
 * conferences whose standard form is an acronym or irregular ISO 4 form.
 * Keys are normalized: lowercased, leading `the ` stripped, `&` → `and`,
 * punctuation collapsed to single spaces.
 */
const CURATED_ABBREVS: Record<string, string> = {
	// Multidisciplinary
	nature: "Nature",
	science: "Science",
	cell: "Cell",
	"nature communications": "Nat. Commun.",
	"science advances": "Sci. Adv.",
	"scientific reports": "Sci. Rep.",
	"national science review": "Natl. Sci. Rev.",
	"science bulletin": "Sci. Bull.",
	"proceedings of the national academy of sciences": "PNAS",
	"proceedings of the national academy of sciences of the united states of america":
		"PNAS",
	"plos one": "PLOS ONE",
	elife: "eLife",
	innovation: "Innovation",

	// Physics, Optics & Astronomy
	"physics reports": "Phys. Rep.",
	"reviews of modern physics": "Rev. Mod. Phys.",
	"physical review letters": "Phys. Rev. Lett.",
	"physical review a": "Phys. Rev. A",
	"physical review b": "Phys. Rev. B",
	"physical review c": "Phys. Rev. C",
	"physical review d": "Phys. Rev. D",
	"physical review e": "Phys. Rev. E",
	"physical review x": "Phys. Rev. X",
	"physical review applied": "Phys. Rev. Appl.",
	"physical review materials": "Phys. Rev. Mater.",
	"physical review research": "Phys. Rev. Res.",
	"physical review fluids": "Phys. Rev. Fluids",
	"physical review accelerators and beams": "Phys. Rev. Accel. Beams",
	"physical review physics education research": "Phys. Rev. Phys. Educ. Res.",
	"prx quantum": "PRX Quantum",
	"prx intelligence": "PRX Intell.",
	"prx energy": "PRX Energy",
	"prx life": "PRX Life",
	"applied physics letters": "Appl. Phys. Lett.",
	"applied physics reviews": "Appl. Phys. Rev.",
	"journal of applied physics": "J. Appl. Phys.",
	"journal of chemical physics": "J. Chem. Phys.",
	"journal of statistical mechanics theory and experiment": "J. Stat. Mech.",
	"journal of high energy physics": "JHEP",
	"journal of cosmology and astroparticle physics": "JCAP",
	"physics letters a": "Phys. Lett. A",
	"physics letters b": "Phys. Lett. B",
	"nuclear physics a": "Nucl. Phys. A",
	"nuclear physics b": "Nucl. Phys. B",
	"new journal of physics": "New J. Phys.",
	"reports on progress in physics": "Rep. Prog. Phys.",
	"annals of physics": "Ann. Phys.",
	"communications physics": "Commun. Phys.",
	"communications in mathematical physics": "Commun. Math. Phys.",
	"quantum science and technology": "Quantum Sci. Technol.",
	"scipost physics": "SciPost Phys.",
	"scipost physics core": "SciPost Phys. Core",
	"scipost physics lecture notes": "SciPost Phys. Lect. Notes",
	"optics express": "Opt. Express",
	"optics letters": "Opt. Lett.",
	"light science and applications": "Light Sci. Appl.",
	"laser and photonics reviews": "Laser Photonics Rev.",
	"astrophysical journal": "Astrophys. J.",
	"astrophysical journal letters": "Astrophys. J. Lett.",
	"astrophysical journal supplement series": "Astrophys. J. Suppl. Ser.",
	"monthly notices of the royal astronomical society":
		"Mon. Not. R. Astron. Soc.",
	"astronomy and astrophysics": "Astron. Astrophys.",
	"chinese physics letters": "Chin. Phys. Lett.",
	"chinese physics b": "Chin. Phys. B",
	"chinese physics c": "Chin. Phys. C",

	// Nature family
	"nature physics": "Nat. Phys.",
	"nature photonics": "Nat. Photonics",
	"nature nanotechnology": "Nat. Nanotechnol.",
	"nature materials": "Nat. Mater.",
	"nature electronics": "Nat. Electron.",
	"nature computational science": "Nat. Comput. Sci.",
	"nature machine intelligence": "Nat. Mach. Intell.",
	"nature astronomy": "Nat. Astron.",
	"nature chemistry": "Nat. Chem.",
	"nature catalysis": "Nat. Catal.",
	"nature energy": "Nat. Energy",
	"nature sustainability": "Nat. Sustain.",
	"nature climate change": "Nat. Clim. Change",
	"nature geoscience": "Nat. Geosci.",
	"nature methods": "Nat. Methods",
	"nature biotechnology": "Nat. Biotechnol.",
	"nature medicine": "Nat. Med.",
	"nature genetics": "Nat. Genet.",
	"nature neuroscience": "Nat. Neurosci.",
	"nature immunology": "Nat. Immunol.",
	"nature microbiology": "Nat. Microbiol.",
	"nature cell biology": "Nat. Cell Biol.",
	"nature chemical biology": "Nat. Chem. Biol.",
	"nature structural and molecular biology": "Nat. Struct. Mol. Biol.",
	"nature biomedical engineering": "Nat. Biomed. Eng.",
	"nature human behaviour": "Nat. Hum. Behav.",
	"nature reviews physics": "Nat. Rev. Phys.",
	"nature reviews materials": "Nat. Rev. Mater.",
	"nature reviews chemistry": "Nat. Rev. Chem.",
	"nature reviews genetics": "Nat. Rev. Genet.",
	"nature reviews neuroscience": "Nat. Rev. Neurosci.",
	"nature reviews drug discovery": "Nat. Rev. Drug Discov.",
	"nature reviews cancer": "Nat. Rev. Cancer",
	"nature reviews immunology": "Nat. Rev. Immunol.",
	"nature reviews molecular cell biology": "Nat. Rev. Mol. Cell Biol.",
	"nature reviews methods primers": "Nat. Rev. Methods Primers",
	"npj quantum information": "npj Quantum Inf.",
	"npj computational materials": "npj Comput. Mater.",

	// Chemistry & Materials
	"journal of the american chemical society": "J. Am. Chem. Soc.",
	"angewandte chemie international edition": "Angew. Chem. Int. Ed.",
	"chemical reviews": "Chem. Rev.",
	"chemical society reviews": "Chem. Soc. Rev.",
	"accounts of chemical research": "Acc. Chem. Res.",
	"chemical science": "Chem. Sci.",
	"journal of physical chemistry letters": "J. Phys. Chem. Lett.",
	"journal of physical chemistry a": "J. Phys. Chem. A",
	"journal of physical chemistry b": "J. Phys. Chem. B",
	"journal of physical chemistry c": "J. Phys. Chem. C",
	"journal of chemical theory and computation": "J. Chem. Theory Comput.",
	"advanced materials": "Adv. Mater.",
	"advanced functional materials": "Adv. Funct. Mater.",
	"advanced energy materials": "Adv. Energy Mater.",
	"advanced science": "Adv. Sci.",
	"acs nano": "ACS Nano",
	"nano letters": "Nano Lett.",
	"nano today": "Nano Today",
	"energy and environmental science": "Energy Environ. Sci.",

	// Biology & Medicine
	"new england journal of medicine": "N. Engl. J. Med.",
	"journal of the american medical association": "JAMA",
	"british medical journal": "BMJ",
	"nucleic acids research": "Nucleic Acids Res.",
	"molecular cell": "Mol. Cell",
	"cell reports": "Cell Rep.",
	"current biology": "Curr. Biol.",
	"genome research": "Genome Res.",
	"genome biology": "Genome Biol.",
	"plos computational biology": "PLOS Comput. Biol.",
	"plos biology": "PLOS Biol.",
	"journal of biological chemistry": "J. Biol. Chem.",
	"journal of molecular biology": "J. Mol. Biol.",
	"journal of neuroscience": "J. Neurosci.",

	// CS / AI / ML Conferences & Journals
	"advances in neural information processing systems": "NeurIPS",
	"neural information processing systems": "NeurIPS",
	"international conference on machine learning": "ICML",
	"international conference on learning representations": "ICLR",
	"ieee cvf conference on computer vision and pattern recognition": "CVPR",
	"ieee conference on computer vision and pattern recognition": "CVPR",
	"conference on computer vision and pattern recognition": "CVPR",
	"ieee cvf international conference on computer vision": "ICCV",
	"ieee international conference on computer vision": "ICCV",
	"international conference on computer vision": "ICCV",
	"european conference on computer vision": "ECCV",
	"ieee cvf winter conference on applications of computer vision": "WACV",
	"aaai conference on artificial intelligence": "AAAI",
	"international joint conference on artificial intelligence": "IJCAI",
	"annual meeting of the association for computational linguistics": "ACL",
	"conference on empirical methods in natural language processing": "EMNLP",
	"empirical methods in natural language processing": "EMNLP",
	"conference of the north american chapter of the association for computational linguistics":
		"NAACL",
	"international conference on computational linguistics": "COLING",
	"conference on language modeling": "COLM",
	"transactions of the association for computational linguistics": "TACL",
	"journal of machine learning research": "JMLR",
	"transactions on machine learning research": "TMLR",
	"international conference on artificial intelligence and statistics":
		"AISTATS",
	"conference on uncertainty in artificial intelligence": "UAI",
	"acm sigkdd international conference on knowledge discovery and data mining":
		"KDD",
	"international acm sigir conference on research and development in information retrieval":
		"SIGIR",
	"acm web conference": "WWW",
	"web conference": "WWW",
	"ieee symposium on security and privacy": "IEEE S&P",
	"usenix security symposium": "USENIX Security",
	"symposium on operating systems principles": "SOSP",
	"usenix symposium on operating systems design and implementation": "OSDI",
	"usenix symposium on networked systems design and implementation": "NSDI",
	"ieee international conference on robotics and automation": "ICRA",
	"ieee rsj international conference on intelligent robots and systems": "IROS",
	"conference on robot learning": "CoRL",
	"international journal of computer vision": "Int. J. Comput. Vis.",
	"communications of the acm": "Commun. ACM",
	"journal of the acm": "J. ACM",
	"acm computing surveys": "ACM Comput. Surv.",
	"acm transactions on graphics": "ACM Trans. Graph.",
	"ieee transactions on pattern analysis and machine intelligence":
		"IEEE Trans. Pattern Anal. Mach. Intell.",
	"ieee transactions on neural networks and learning systems":
		"IEEE Trans. Neural Netw. Learn. Syst.",
	"ieee transactions on image processing": "IEEE Trans. Image Process.",
	"ieee transactions on knowledge and data engineering":
		"IEEE Trans. Knowl. Data Eng.",
	"ieee transactions on information theory": "IEEE Trans. Inf. Theory",
	"ieee transactions on signal processing": "IEEE Trans. Signal Process.",
	"ieee transactions on visualization and computer graphics":
		"IEEE Trans. Vis. Comput. Graph.",
	"ieee transactions on software engineering": "IEEE Trans. Softw. Eng.",
	"ieee transactions on computers": "IEEE Trans. Comput.",
	"ieee transactions on robotics": "IEEE Trans. Robot.",
};

/** Stop words omitted in multi-word titles per ISO 4 rules. */
const STOP_WORDS = new Set([
	"of",
	"the",
	"in",
	"on",
	"for",
	"and",
	"&",
	"to",
	"a",
	"an",
	"at",
	"by",
	"from",
	"with",
	"de",
	"du",
	"des",
	"la",
	"le",
	"les",
	"et",
	"der",
	"die",
	"das",
	"und",
	"fur",
	"für",
	"zur",
	"zum",
	"di",
	"del",
	"della",
]);

/**
 * High-frequency ISO 4 (LTWA) word abbreviations (lowercased input →
 * capitalized abbreviation with trailing period). Only words that actually
 * shorten are listed; words unchanged by ISO 4 (e.g. `Quantum`, `Energy`,
 * `Methods`) pass through verbatim.
 */
const LTWA_WORDS: Record<string, string> = {
	abstract: "Abstr.",
	abstracts: "Abstr.",
	academic: "Acad.",
	academy: "Acad.",
	accelerator: "Accel.",
	accelerators: "Accel.",
	accounts: "Acc.",
	acoustic: "Acoust.",
	acoustical: "Acoust.",
	acoustics: "Acoust.",
	advanced: "Adv.",
	advances: "Adv.",
	aeronautical: "Aeronaut.",
	aeronautics: "Aeronaut.",
	african: "Afr.",
	agricultural: "Agric.",
	agriculture: "Agric.",
	almanac: "Alm.",
	american: "Am.",
	analysis: "Anal.",
	analytical: "Anal.",
	anesthesiology: "Anesthesiol.",
	angewandte: "Angew.",
	annals: "Ann.",
	annual: "Annu.",
	application: "Appl.",
	applications: "Appl.",
	applied: "Appl.",
	architecture: "Archit.",
	archive: "Arch.",
	archives: "Arch.",
	artificial: "Artif.",
	association: "Assoc.",
	astronomical: "Astron.",
	astronomy: "Astron.",
	astrophysical: "Astrophys.",
	astrophysics: "Astrophys.",
	atlantic: "Atl.",
	atmospheric: "Atmos.",
	atomic: "At.",
	australian: "Aust.",
	automation: "Autom.",
	autonomous: "Auton.",
	bacteriology: "Bacteriol.",
	behavior: "Behav.",
	behavioral: "Behav.",
	behaviour: "Behav.",
	behavioural: "Behav.",
	bibliographies: "Bibliogr.",
	bibliography: "Bibliogr.",
	biochemical: "Biochem.",
	biochemistry: "Biochem.",
	bioengineering: "Bioeng.",
	biological: "Biol.",
	biology: "Biol.",
	biomaterials: "Biomater.",
	biomedical: "Biomed.",
	biophysical: "Biophys.",
	biophysics: "Biophys.",
	biotechnology: "Biotechnol.",
	botanical: "Bot.",
	botany: "Bot.",
	brazilian: "Braz.",
	british: "Br.",
	bulletin: "Bull.",
	canadian: "Can.",
	cardiology: "Cardiol.",
	catalysis: "Catal.",
	catalog: "Cat.",
	catalogue: "Cat.",
	cellular: "Cell.",
	central: "Cent.",
	ceramics: "Ceram.",
	chemical: "Chem.",
	chemie: "Chem.",
	chemistry: "Chem.",
	chinese: "Chin.",
	chronicle: "Chron.",
	climate: "Clim.",
	clinical: "Clin.",
	cognitive: "Cogn.",
	colloquium: "Colloq.",
	combinatorial: "Comb.",
	combinatorics: "Comb.",
	communication: "Commun.",
	communications: "Commun.",
	comparative: "Comp.",
	composite: "Compos.",
	composites: "Compos.",
	computation: "Comput.",
	computational: "Comput.",
	computations: "Comput.",
	computer: "Comput.",
	computers: "Comput.",
	computing: "Comput.",
	condensed: "Condens.",
	conference: "Conf.",
	congress: "Congr.",
	contemporary: "Contemp.",
	corrosion: "Corros.",
	cryogenics: "Cryog.",
	cryptography: "Cryptogr.",
	crystallography: "Crystallogr.",
	current: "Curr.",
	cybernetics: "Cybern.",
	cybersecurity: "Cybersecur.",
	danish: "Dan.",
	department: "Dep.",
	dermatology: "Dermatol.",
	design: "Des.",
	development: "Dev.",
	developmental: "Dev.",
	diagnostics: "Diagn.",
	differential: "Differ.",
	digest: "Dig.",
	directory: "Dir.",
	discovery: "Discov.",
	disease: "Dis.",
	diseases: "Dis.",
	distributed: "Distrib.",
	documentation: "Doc.",
	dynamical: "Dyn.",
	dynamics: "Dyn.",
	ecological: "Ecol.",
	ecology: "Ecol.",
	economic: "Econ.",
	economics: "Econ.",
	edition: "Ed.",
	education: "Educ.",
	educational: "Educ.",
	electrical: "Electr.",
	electrochemical: "Electrochem.",
	electrochemistry: "Electrochem.",
	electronic: "Electron.",
	electronics: "Electron.",
	empirical: "Empir.",
	encyclopedia: "Encycl.",
	endocrinology: "Endocrinol.",
	engineering: "Eng.",
	england: "Engl.",
	english: "Engl.",
	entomology: "Entomol.",
	environment: "Environ.",
	environmental: "Environ.",
	epidemiology: "Epidemiol.",
	equation: "Equ.",
	equations: "Equ.",
	european: "Eur.",
	evolution: "Evol.",
	evolutionary: "Evol.",
	experiment: "Exp.",
	experimental: "Exp.",
	financial: "Financ.",
	finnish: "Finl.",
	forestry: "For.",
	foundation: "Found.",
	foundations: "Found.",
	french: "Fr.",
	frontiers: "Front.",
	functional: "Funct.",
	fundamental: "Fundam.",
	gastroenterology: "Gastroenterol.",
	general: "Gen.",
	genetics: "Genet.",
	geological: "Geol.",
	geology: "Geol.",
	geometry: "Geom.",
	geophysical: "Geophys.",
	geophysics: "Geophys.",
	geoscience: "Geosci.",
	geosciences: "Geosci.",
	german: "Ger.",
	global: "Glob.",
	graphics: "Graph.",
	handbook: "Handb.",
	hardware: "Hardw.",
	hematology: "Hematol.",
	history: "Hist.",
	horticulture: "Hortic.",
	human: "Hum.",
	hydrology: "Hydrol.",
	immunology: "Immunol.",
	industrial: "Ind.",
	infectious: "Infect.",
	informatics: "Inform.",
	information: "Inf.",
	inorganic: "Inorg.",
	institute: "Inst.",
	instrumentation: "Instrum.",
	instruments: "Instrum.",
	intelligence: "Intell.",
	intelligent: "Intell.",
	interactive: "Interact.",
	interdisciplinary: "Interdiscip.",
	international: "Int.",
	israeli: "Isr.",
	italian: "Ital.",
	japanese: "Jpn.",
	journal: "J.",
	knowledge: "Knowl.",
	laboratory: "Lab.",
	language: "Lang.",
	languages: "Lang.",
	latin: "Lat.",
	learning: "Learn.",
	lecture: "Lect.",
	letter: "Lett.",
	letters: "Lett.",
	library: "Libr.",
	linguistics: "Linguist.",
	logic: "Log.",
	machine: "Mach.",
	magazine: "Mag.",
	magnetic: "Magn.",
	magnetism: "Magn.",
	management: "Manag.",
	material: "Mater.",
	materials: "Mater.",
	mathematical: "Math.",
	mathematics: "Math.",
	measurement: "Meas.",
	measurements: "Meas.",
	mechanical: "Mech.",
	mechanics: "Mech.",
	medical: "Med.",
	medicine: "Med.",
	meeting: "Meet.",
	memoranda: "Memo.",
	metabolism: "Metab.",
	metallurgical: "Metall.",
	metallurgy: "Metall.",
	meteorology: "Meteorol.",
	mexican: "Mex.",
	microbiology: "Microbiol.",
	microelectronics: "Microelectron.",
	microscopy: "Microsc.",
	mineralogy: "Mineral.",
	mining: "Min.",
	mobile: "Mob.",
	modeling: "Model.",
	modelling: "Model.",
	modern: "Mod.",
	molecular: "Mol.",
	monographs: "Monogr.",
	monthly: "Mon.",
	multidisciplinary: "Multidiscip.",
	multimedia: "Multimed.",
	nanomaterials: "Nanomater.",
	nanotechnology: "Nanotechnol.",
	national: "Natl.",
	natural: "Nat.",
	nature: "Nat.",
	netherlands: "Neth.",
	network: "Netw.",
	networking: "Netw.",
	networks: "Netw.",
	neurology: "Neurol.",
	neuroscience: "Neurosci.",
	nordic: "Nord.",
	northern: "North.",
	norwegian: "Nor.",
	notices: "Not.",
	nuclear: "Nucl.",
	numerical: "Numer.",
	nutrition: "Nutr.",
	oceanography: "Oceanogr.",
	oncology: "Oncol.",
	operating: "Oper.",
	ophthalmology: "Ophthalmol.",
	optical: "Opt.",
	optics: "Opt.",
	optimization: "Optim.",
	optoelectronics: "Optoelectron.",
	organic: "Org.",
	pacific: "Pac.",
	paleontology: "Paleontol.",
	papers: "Pap.",
	part: "Pt.",
	pathology: "Pathol.",
	pediatrics: "Pediatr.",
	perspectives: "Perspect.",
	pharmacology: "Pharmacol.",
	philosophy: "Philos.",
	photobiology: "Photobiol.",
	photochemistry: "Photochem.",
	physical: "Phys.",
	physics: "Phys.",
	physiology: "Physiol.",
	polish: "Pol.",
	political: "Polit.",
	polymer: "Polym.",
	polymers: "Polym.",
	probability: "Probab.",
	proceedings: "Proc.",
	processing: "Process.",
	programming: "Program.",
	progress: "Prog.",
	protocols: "Protoc.",
	psychological: "Psychol.",
	psychology: "Psychol.",
	public: "Publ.",
	quarterly: "Q.",
	radiology: "Radiol.",
	recognition: "Recognit.",
	record: "Rec.",
	records: "Rec.",
	regional: "Reg.",
	register: "Regist.",
	report: "Rep.",
	reports: "Rep.",
	representation: "Represent.",
	representations: "Represent.",
	research: "Res.",
	retrieval: "Retr.",
	review: "Rev.",
	reviews: "Rev.",
	rheumatology: "Rheumatol.",
	robotics: "Robot.",
	royal: "R.",
	russian: "Russ.",
	science: "Sci.",
	sciences: "Sci.",
	scientific: "Sci.",
	section: "Sect.",
	security: "Secur.",
	seismology: "Seismol.",
	semiconductor: "Semicond.",
	semiconductors: "Semicond.",
	sensors: "Sens.",
	series: "Ser.",
	simulation: "Simul.",
	society: "Soc.",
	sociology: "Sociol.",
	software: "Softw.",
	southern: "South.",
	spanish: "Span.",
	spectroscopy: "Spectrosc.",
	statistical: "Stat.",
	statistics: "Stat.",
	stochastic: "Stoch.",
	structural: "Struct.",
	structure: "Struct.",
	supplement: "Suppl.",
	surface: "Surf.",
	surfaces: "Surf.",
	surgery: "Surg.",
	surgical: "Surg.",
	survey: "Surv.",
	surveys: "Surv.",
	sustainability: "Sustain.",
	sustainable: "Sustain.",
	swedish: "Swed.",
	swiss: "Switz.",
	symposium: "Symp.",
	system: "Syst.",
	systems: "Syst.",
	technical: "Tech.",
	technologies: "Technol.",
	technology: "Technol.",
	telecommunications: "Telecommun.",
	theoretical: "Theor.",
	therapeutic: "Ther.",
	therapeutics: "Ther.",
	therapy: "Ther.",
	thermodynamics: "Thermodyn.",
	topology: "Topol.",
	toxicology: "Toxicol.",
	transaction: "Trans.",
	transactions: "Trans.",
	university: "Univ.",
	veterinary: "Vet.",
	vibrations: "Vib.",
	virology: "Virol.",
	vision: "Vis.",
	visualization: "Vis.",
	weekly: "Wkly.",
	western: "West.",
	wireless: "Wirel.",
	yearbook: "Yearb.",
	zoology: "Zool.",
};

const HAS_LATIN_RE = /[A-Za-z]/;
const ALREADY_ABBREV_RE = /\b[A-Za-z]{1,8}\./;
const TRAILING_ACRONYM_RE = /\(([A-Z][A-Za-z0-9&/-]{1,14})\)\s*$/;
const LEADING_PROCEEDINGS_RE =
	/^(?:proceedings of (?:the )?)?(?:(?:\d{1,2}(?:st|nd|rd|th)|\d{4})\s+)+/i;

/**
 * Own-key lookups only: publication names are attacker-controllable input
 * (e.g. a venue named `constructor` must not hit `Object.prototype`).
 */
const CURATED_LOOKUP: ReadonlyMap<string, string> = new Map(
	Object.entries(CURATED_ABBREVS),
);
const LTWA_LOOKUP: ReadonlyMap<string, string> = new Map(
	Object.entries(LTWA_WORDS),
);

function normalizeVenueKey(name: string): string {
	return name
		.trim()
		.replace(/^the\s+/i, "")
		.replace(/&/g, " and ")
		.replace(/[^A-Za-z0-9]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

function matchCase(source: string, replacement: string): string {
	if (!source) return replacement;
	const first = source[0];
	if (first && first === first.toLowerCase() && first !== first.toUpperCase()) {
		return replacement[0].toLowerCase() + replacement.slice(1);
	}
	return replacement;
}

function abbreviateSimpleWord(word: string): string {
	// Keep short acronyms, single section letters (A/B/C/X), and Roman numerals.
	if (/^[A-Z0-9&/]{1,6}$/.test(word)) return word;
	const hit = LTWA_LOOKUP.get(word.toLowerCase());
	return hit ? matchCase(word, hit) : word;
}

function abbreviateToken(token: string): string {
	const match = token.match(/^([^A-Za-z]*)([A-Za-z-]+)([^A-Za-z]*)$/);
	if (!match) return token;
	const [, prefix, core, suffix] = match;
	if (!core) return token;
	const parts = core.split("-");
	const abbreviated = parts
		.map((part) => (part ? abbreviateSimpleWord(part) : part))
		.join("-");
	// Avoid double period if suffix already starts with one.
	const cleanSuffix =
		abbreviated.endsWith(".") && suffix.startsWith(".")
			? suffix.slice(1)
			: suffix;
	return `${prefix}${abbreviated}${cleanSuffix}`;
}

/**
 * Abbreviate a published journal or conference name using curated venue
 * overrides first and ISO 4 (LTWA) word rules as fallback.
 *
 * Single-word titles (`Nature`, `Science`, `Cell`), non-Latin titles
 * (`物理学报`), and already-abbreviated strings (`Phys. Rev. B`) pass through
 * unchanged.
 */
export function abbreviatePublication(raw: string): string {
	const trimmed = raw.trim().replace(/\s+/g, " ");
	if (!trimmed || !HAS_LATIN_RE.test(trimmed)) return trimmed;

	// 1. Exact curated match (including `Proceedings of the YYYY <Venue>` forms).
	const key = normalizeVenueKey(trimmed);
	const curated = CURATED_LOOKUP.get(key);
	if (curated) return curated;

	const strippedProc = trimmed
		.replace(TRAILING_ACRONYM_RE, "")
		.replace(LEADING_PROCEEDINGS_RE, "")
		.replace(/^proceedings of (?:the )?/i, "")
		.trim();
	const strippedKey = normalizeVenueKey(strippedProc);
	const strippedCurated = strippedKey
		? CURATED_LOOKUP.get(strippedKey)
		: undefined;
	if (strippedCurated) {
		return strippedCurated;
	}

	// 2. Trailing explicit conference acronym, e.g. `... Conference ... (CVPR)`.
	const trailingAcronym = trimmed.match(TRAILING_ACRONYM_RE)?.[1];
	if (
		trailingAcronym &&
		/\b(conference|symposium|workshop|proceedings|meeting|congress)\b/i.test(
			trimmed,
		)
	) {
		return trailingAcronym;
	}

	// 3. Already abbreviated (contains `Word.`) → leave as-is.
	if (ALREADY_ABBREV_RE.test(trimmed)) return trimmed;

	// 4. ISO 4 single-word rule: one-word titles are never abbreviated.
	const rawTokens = trimmed.split(" ");
	const isStopToken = (tok: string, index: number): boolean => {
		const rawCore = tok.replace(/^[^A-Za-z&]+|[^A-Za-z&]+$/g, "");
		// Capital "A" after the first word is a journal section (e.g. `Journal of Physics A:`),
		// never the English article "a".
		if (rawCore === "A" && index > 0) return false;
		return STOP_WORDS.has(rawCore.toLowerCase());
	};
	const contentTokens = rawTokens.filter(
		(tok, index) => !isStopToken(tok, index),
	);
	if (contentTokens.length <= 1) return trimmed;

	// 5. General ISO 4 word-by-word abbreviation.
	const out: string[] = [];
	for (let i = 0; i < rawTokens.length; i++) {
		const token = rawTokens[i];
		if (isStopToken(token, i)) {
			continue;
		}
		out.push(abbreviateToken(token));
	}
	return out.length > 0 ? out.join(" ") : trimmed;
}
