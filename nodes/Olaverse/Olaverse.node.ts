import type {
	IBinaryKeyData,
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';

// Programmatic rather than declarative: extraction can read an image from a previous node's binary data, and a long
// document becomes an asynchronous job that this node creates and then polls until it's done.

const PLAIN_LIMIT = 120_000; // characters /v1/extract takes in one call; longer text runs as a job
const IMAGE_TYPES = ['image/jpeg', 'image/png'];

const DIACRITIC_LANGUAGES = [
	{ name: 'Arabic', value: 'ara' },
	{ name: 'French', value: 'fra' },
	{ name: 'Hausa', value: 'hau' },
	{ name: 'Igbo', value: 'ibo' },
	{ name: 'Italian', value: 'ita' },
	{ name: 'Polish', value: 'pol' },
	{ name: 'Portuguese', value: 'por' },
	{ name: 'Spanish', value: 'spa' },
	{ name: 'Turkish', value: 'tur' },
	{ name: 'Vietnamese', value: 'vie' },
	{ name: 'Yorùbá', value: 'yor' },
];

const SPEECH_LANGUAGES = [
	{ name: 'Acholi', value: 'ach' },
	{ name: 'Akan (Twi)', value: 'aka' },
	{ name: 'Bambara', value: 'bam' },
	{ name: 'Baoulé', value: 'bci' },
	{ name: 'Chichewa', value: 'nya' },
	{ name: 'Dholuo', value: 'luo' },
	{ name: 'Dutch', value: 'nld' },
	{ name: 'English', value: 'eng' },
	{ name: 'Ewe', value: 'ewe' },
	{ name: 'French', value: 'fra' },
	{ name: 'Fula', value: 'ful' },
	{ name: 'German', value: 'deu' },
	{ name: 'Hausa', value: 'hau' },
	{ name: 'Igbo', value: 'ibo' },
	{ name: 'Italian', value: 'ita' },
	{ name: 'Kikuyu', value: 'kik' },
	{ name: 'Kinyarwanda', value: 'kin' },
	{ name: 'Lingala', value: 'lin' },
	{ name: 'Luganda', value: 'lug' },
	{ name: 'Ndebele', value: 'nde' },
	{ name: 'Nigerian Pidgin', value: 'pcm' },
	{ name: 'Oromo', value: 'orm' },
	{ name: 'Polish', value: 'pol' },
	{ name: 'Portuguese', value: 'por' },
	{ name: 'Runyankole', value: 'nyn' },
	{ name: 'Shona', value: 'sna' },
	{ name: 'Spanish', value: 'spa' },
	{ name: 'Swahili', value: 'swa' },
	{ name: 'Wolof', value: 'wol' },
	{ name: 'Yorùbá', value: 'yor' },
];

// The Mini is faster and cheaper; the other model has every language, saved voices and expression tags.
const SPEECH_MINI = 'mist-tts-mini-1.0';
const SPEECH_30 = 'mist-tts-1.1';
const MINI_LANGUAGES = ['yor', 'hau', 'ibo', 'pcm', 'ewe', 'aka', 'swa', 'lug', 'kin', 'eng'];

/** The built-in voices, by language code, from GET /v1/models. */
const voicesOf = (models: IDataObject, id: string): Record<string, string[]> =>
	(((models.data as IDataObject[]) ?? []).find((m) => m.id === id)?.voices as Record<
		string,
		string[]
	>) ?? {};

export class Olaverse implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Olaverse',
		name: 'olaverse',
		icon: { light: 'file:olaverse.svg', dark: 'file:olaverse.dark.svg' },
		group: ['transform'],
		version: [1],
		subtitle: '={{$parameter["operation"]}}',
		description:
			'Document extraction with calibrated confidence, decisions, language ID in 608 languages, diacritics, text to speech, and questions, exams and quizzes',
		defaults: {
			name: 'Olaverse',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'olaverseApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Document', value: 'document' },
					{ name: 'Speech', value: 'speech' },
					{ name: 'Teaching', value: 'teaching' },
					{ name: 'Text', value: 'text' },
				],
				default: 'document',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['document'] } },
				options: [
					{
						name: 'Extract',
						value: 'extract',
						description:
							'Turn a document (text or an image) into JSON from a template, with a confidence for every field',
						action: 'Extract fields from a document',
					},
				],
				default: 'extract',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['text'] } },
				options: [
					{
						name: 'Decide',
						value: 'decide',
						description:
							'Answer typed questions about a message or record, with a calibrated probability for every answer',
						action: 'Decide about a message',
					},
					{
						name: 'Detect Language',
						value: 'detectLanguage',
						description: 'Identify the language of a text among 608 languages',
						action: 'Detect the language of a text',
					},
					{
						name: 'Generate Questions',
						value: 'generateQuestions',
						description:
							'Write the questions a passage answers, in its own language or another (324 languages)',
						action: 'Generate questions from a passage',
					},
					{
						name: 'Restore Diacritics',
						value: 'restoreDiacritics',
						description: 'Put back tone marks, accents and Arabic vowel marks',
						action: 'Restore diacritics in a text',
					},
				],
				default: 'decide',
			},

			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['speech'] } },
				options: [
					{
						name: 'Generate',
						value: 'generate',
						description: 'Read a text aloud in one of 30 languages, as an MP3 or WAV file',
						action: 'Generate speech from a text',
					},
				],
				default: 'generate',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['teaching'] } },
				options: [
					{
						name: 'Coach Writing',
						value: 'coachWriting',
						description:
							'Ask questions that help a student improve their own story, without writing any of it',
						action: 'Coach a story draft',
					},
					{
						name: 'Generate Exam Questions',
						value: 'generateExam',
						description:
							'Write exam practice items from teaching material, with answers and explanations',
						action: 'Generate exam questions from teaching material',
					},
					{
						name: 'Generate Quiz',
						value: 'generateQuiz',
						description: 'Write a starter or exit quiz for a lesson, with the answer key',
						action: 'Generate a quiz for a lesson',
					},
				],
				default: 'generateExam',
			},

			// ---- Document: Extract ----
			{
				displayName: 'Template',
				name: 'template',
				type: 'json',
				required: true,
				default:
					'{\n  "merchant": "verbatim-string",\n  "date": "date",\n  "total": "number",\n  "items": [{"name": "verbatim-string", "price": "number"}]\n}',
				description:
					'The shape of the answer. Each leaf names a type: verbatim-string, string, number, integer, date, date-time, boolean, ["a", "b"] (pick one), ["string"] (a list) or [{...}] (a list of objects).',
				displayOptions: { show: { resource: ['document'], operation: ['extract'] } },
			},
			{
				displayName: 'Input',
				name: 'input',
				type: 'options',
				options: [
					{ name: 'Text', value: 'text', description: 'The document as text' },
					{
						name: 'Image (Binary)',
						value: 'image',
						description: 'A JPEG or PNG from a previous node, such as an email attachment',
					},
				],
				default: 'text',
				displayOptions: { show: { resource: ['document'], operation: ['extract'] } },
			},
			{
				displayName: 'Text',
				name: 'documentText',
				type: 'string',
				typeOptions: { rows: 6 },
				required: true,
				default: '',
				description:
					'The document as text. Over 120,000 characters it runs as a long-document job: split, extracted in parallel and merged.',
				displayOptions: {
					show: { resource: ['document'], operation: ['extract'], input: ['text'] },
				},
			},
			{
				displayName: 'Input Binary Field',
				name: 'binaryPropertyName',
				type: 'string',
				required: true,
				default: 'data',
				description: 'The name of the binary field holding the image',
				displayOptions: {
					show: { resource: ['document'], operation: ['extract'], input: ['image'] },
				},
			},
			{
				displayName: 'Options',
				name: 'extractOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['document'], operation: ['extract'] } },
				options: [
					{
						displayName: 'Instructions',
						name: 'instructions',
						type: 'string',
						default: '',
						placeholder: 'Dates are day/month/year',
						description: 'Optional guidance for the model',
					},
					{
						displayName: 'Max Wait for Long Documents (Seconds)',
						name: 'maxWait',
						type: 'number',
						typeOptions: { minValue: 30 },
						default: 900,
						description:
							'How long to wait for a long-document job before returning its ID (and status "running") instead of the result',
					},
				],
			},

			// ---- Text: Decide ----
			{
				displayName: 'State',
				name: 'state',
				type: 'string',
				typeOptions: { rows: 4 },
				required: true,
				default: '',
				placeholder: 'I was charged twice, please refund me',
				description:
					'The message, ticket or record to decide about. A JSON object is sent as a structured record.',
				displayOptions: { show: { resource: ['text'], operation: ['decide'] } },
			},
			{
				displayName: 'Questions',
				name: 'questions',
				type: 'json',
				required: true,
				default:
					'{\n  "refund": {"type": "noul", "instructions": "The customer is asking for money back."},\n  "team": {"type": "choice", "instructions": "Which team should handle this?", "criteria": {"billing": "payments and refunds", "delivery": "orders in transit"}},\n  "urgency": {"type": "score", "instructions": "How urgent is this?", "criteria": ["can wait", "today", "immediately"]}\n}',
				description:
					'Typed questions: noul (is this true?), choice (pick one of named options) or score (an ordered scale)',
				displayOptions: { show: { resource: ['text'], operation: ['decide'] } },
			},

			// ---- Text: Detect Language / Restore Diacritics / Generate Questions ----
			{
				displayName: 'Text',
				name: 'text',
				type: 'string',
				typeOptions: { rows: 3 },
				required: true,
				default: '',
				displayOptions: {
					show: {
						resource: ['text'],
						operation: ['detectLanguage', 'restoreDiacritics', 'generateQuestions'],
					},
				},
			},
			{
				displayName: 'Mode',
				name: 'mode',
				type: 'options',
				options: [
					{
						name: 'Traffic',
						value: 'traffic',
						description: 'User messages and chat: favours languages people actually use',
					},
					{
						name: 'Coverage',
						value: 'coverage',
						description: 'Every language equal, for building corpora',
					},
				],
				default: 'traffic',
				displayOptions: { show: { resource: ['text'], operation: ['detectLanguage'] } },
			},
			{
				displayName: 'Label Mixed Languages',
				name: 'segments',
				type: 'boolean',
				default: false,
				description:
					'Whether to also give the language of every run of words, for messages that mix languages (beta)',
				displayOptions: { show: { resource: ['text'], operation: ['detectLanguage'] } },
			},
			{
				displayName: 'Expected Languages',
				name: 'expectedLanguages',
				type: 'string',
				default: '',
				placeholder: 'e.g. kin, eng',
				description:
					'Up to 6 language codes, separated by commas. Naming them is more accurate. Leave empty for any language.',
				displayOptions: {
					show: { resource: ['text'], operation: ['detectLanguage'], segments: [true] },
				},
			},
			{
				displayName: 'Language',
				name: 'language',
				type: 'options',
				options: DIACRITIC_LANGUAGES,
				default: 'yor',
				displayOptions: { show: { resource: ['text'], operation: ['restoreDiacritics'] } },
			},
			{
				displayName: 'Let the Model Decide How Many',
				name: 'autoCount',
				type: 'boolean',
				default: false,
				description:
					'Whether to let the model write as many questions as the passage supports, instead of a set number',
				displayOptions: { show: { resource: ['text'], operation: ['generateQuestions'] } },
			},
			{
				displayName: 'Number of Questions',
				name: 'n',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 100 },
				default: 3,
				description:
					'A maximum, spread over the passage (at most 5 per 2,000 characters); a passage that supports fewer gives fewer',
				displayOptions: {
					show: { resource: ['text'], operation: ['generateQuestions'], autoCount: [false] },
				},
			},
			{
				displayName: 'Question Language',
				name: 'questionLanguage',
				type: 'string',
				default: '',
				placeholder: 'e.g. English, French, Swahili',
				description:
					'Leave empty for the passage’s own language. English or French work for any passage; Spanish, Hindi, Chinese, Swahili, Yoruba, Amharic and 24 more work from an English or French passage.',
				displayOptions: { show: { resource: ['text'], operation: ['generateQuestions'] } },
			},

			// ---- Speech: Generate ----
			{
				displayName: 'Text',
				name: 'speechText',
				type: 'string',
				typeOptions: { rows: 4 },
				required: true,
				default: '',
				description:
					'Up to 2,000 characters in the ten languages of the faster model, or 1,000 in the others. Write Yorùbá with its tone marks.',
				displayOptions: { show: { resource: ['speech'], operation: ['generate'] } },
			},
			{
				displayName: 'Language',
				name: 'speechLanguage',
				type: 'options',
				options: SPEECH_LANGUAGES,
				default: 'eng',
				description: 'The language of the text',
				displayOptions: { show: { resource: ['speech'], operation: ['generate'] } },
			},
			{
				displayName: 'Voice Name or ID',
				name: 'voice',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getVoices' },
				default: '',
				description:
					'Any voice can read any language, with its own accent. Voices saved to your Olaverse account come first. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
				displayOptions: { show: { resource: ['speech'], operation: ['generate'] } },
			},
			{
				displayName: 'Options',
				name: 'speechOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['speech'], operation: ['generate'] } },
				options: [
					{
						displayName: 'Format',
						name: 'format',
						type: 'options',
						options: [
							{ name: 'MP3', value: 'mp3' },
							{ name: 'WAV', value: 'wav' },
						],
						default: 'mp3',
					},
					{
						displayName: 'Model',
						name: 'model',
						type: 'options',
						options: [
							{ name: 'Choose for Me', value: 'auto' },
							{
								name: 'MIST-TTS 1.1',
								value: SPEECH_30,
								description:
									'30 languages, saved voices and expression tags such as &lt;happy&gt; (beta)',
							},
							{
								name: 'MIST-TTS Mini 1.0',
								value: SPEECH_MINI,
								description: 'Faster, in ten languages',
							},
						],
						default: 'auto',
					},
					{
						displayName: 'Output Binary Field',
						name: 'binaryField',
						type: 'string',
						default: 'data',
						description: 'The name of the binary field to put the audio in',
					},
				],
			},

			// ---- Teaching ----
			{
				displayName: 'Teaching Material',
				name: 'source',
				type: 'string',
				typeOptions: { rows: 6 },
				required: true,
				default: '',
				description:
					'A textbook page, lesson notes, an article or a chapter, up to 200,000 characters',
				displayOptions: { show: { resource: ['teaching'], operation: ['generateExam'] } },
			},
			{
				displayName: 'Subject',
				name: 'subject',
				type: 'string',
				default: 'General',
				placeholder: 'e.g. Biology',
				displayOptions: { show: { resource: ['teaching'], operation: ['generateExam'] } },
			},
			{
				displayName: 'Question Type',
				name: 'questionType',
				type: 'options',
				options: [
					{ name: 'Fill the Gap', value: 'fill_gap' },
					{ name: 'Multiple Choice', value: 'mcq' },
					{ name: 'Open Questions', value: 'questions' },
					{ name: 'Short Answer', value: 'short_answer' },
					{ name: 'True or False', value: 'true_false' },
				],
				default: 'mcq',
				displayOptions: { show: { resource: ['teaching'], operation: ['generateExam'] } },
			},
			{
				displayName: 'Number of Questions',
				name: 'examCount',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 50 },
				default: 5,
				displayOptions: { show: { resource: ['teaching'], operation: ['generateExam'] } },
			},
			{
				displayName: 'Difficulty',
				name: 'difficulty',
				type: 'options',
				options: [
					{ name: 'Easy', value: 'easy' },
					{ name: 'Hard', value: 'hard' },
					{ name: 'Medium', value: 'medium' },
					{ name: 'Mixed', value: 'mixed' },
				],
				default: 'mixed',
				displayOptions: { show: { resource: ['teaching'], operation: ['generateExam'] } },
			},
			{
				displayName: 'Lesson',
				name: 'lesson',
				type: 'json',
				required: true,
				default:
					'{\n  "title": "Photosynthesis",\n  "subject": "Science",\n  "key_learning_points": ["Plants make glucose from carbon dioxide and water using light energy."],\n  "misconceptions": ["Plants get their food from the soil."]\n}',
				description:
					'The title and subject and, as far as known, key_stage, outcome, key_learning_points, misconceptions, keywords and prior_knowledge',
				displayOptions: { show: { resource: ['teaching'], operation: ['generateQuiz'] } },
			},
			{
				displayName: 'Quiz',
				name: 'quiz',
				type: 'options',
				options: [
					{ name: 'Exit', value: 'exit', description: 'Checks what pupils learned' },
					{
						name: 'Starter',
						value: 'starter',
						description: 'Checks what pupils should already know',
					},
				],
				default: 'exit',
				displayOptions: { show: { resource: ['teaching'], operation: ['generateQuiz'] } },
			},
			{
				displayName: 'Items',
				name: 'quizItems',
				type: 'json',
				required: true,
				default: '{"mcq": 4, "short_answer": 1, "match": 1}',
				description:
					'How many of each question type, 1 to 12 in all: mcq, mcq_multi, fill_gap, short_answer, match and order',
				displayOptions: { show: { resource: ['teaching'], operation: ['generateQuiz'] } },
			},
			{
				displayName: 'Story Draft',
				name: 'draft',
				type: 'string',
				typeOptions: { rows: 6 },
				required: true,
				default: '',
				description: 'The student’s own draft, up to 12,000 characters',
				displayOptions: { show: { resource: ['teaching'], operation: ['coachWriting'] } },
			},
			{
				displayName: 'Age',
				name: 'age',
				type: 'options',
				options: [
					{ name: '9 to 10', value: '9-10' },
					{ name: '11 to 12', value: '11-12' },
					{ name: '13 to 14', value: '13-14' },
					{ name: '15 to 17', value: '15-17' },
				],
				default: '11-12',
				displayOptions: { show: { resource: ['teaching'], operation: ['coachWriting'] } },
			},
			{
				displayName: 'Output Language',
				name: 'teachingLanguage',
				type: 'string',
				default: 'English',
				placeholder: 'e.g. French',
				description:
					'A language name or code. 34 languages, strongest in English; have a speaker check the others.',
				displayOptions: { show: { resource: ['teaching'] } },
			},
		],
	};

	methods = {
		loadOptions: {
			async getVoices(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const credentials = await this.getCredentials('olaverseApi');
				const baseURL = String(credentials.baseUrl || 'https://api.olaverselab.com').replace(
					/\/+$/,
					'',
				);
				const get = async (url: string) =>
					(await this.helpers.httpRequestWithAuthentication.call(this, 'olaverseApi', {
						method: 'GET',
						baseURL,
						url,
						json: true,
					})) as IDataObject;

				const builtIn = voicesOf(await get('/v1/models'), SPEECH_30);
				let saved: IDataObject[] = [];
				try {
					saved = ((await get('/v1/voices')).voices as IDataObject[]) ?? [];
				} catch {
					// a key without an account of its own has no saved voices
				}
				return [
					{ name: 'Default for the Language', value: '' },
					...saved.map((v) => ({
						name: `${String(v.name)} (My Voice, Beta)`,
						value: String(v.id),
					})),
					...SPEECH_LANGUAGES.flatMap((l) =>
						(builtIn[l.value] ?? []).map((v) => ({
							name: `${v.charAt(0).toUpperCase()}${v.slice(1)} (${l.name})`,
							value: v,
						})),
					),
				];
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const credentials = await this.getCredentials('olaverseApi');
		const baseURL = String(credentials.baseUrl || 'https://api.olaverselab.com').replace(
			/\/+$/,
			'',
		);

		const call = async (method: IHttpRequestMethods, path: string, body?: IDataObject) =>
			(await this.helpers.httpRequestWithAuthentication.call(this, 'olaverseApi', {
				method,
				baseURL,
				url: path,
				body,
				json: true,
				timeout: 240_000,
			})) as IDataObject;

		const parseJson = (value: unknown, name: string, itemIndex: number): IDataObject => {
			if (typeof value === 'object' && value !== null) return value as IDataObject;
			try {
				return JSON.parse(String(value)) as IDataObject;
			} catch {
				throw new NodeOperationError(this.getNode(), `'${name}' must be valid JSON`, { itemIndex });
			}
		};

		let miniVoices: string[] | undefined; // read once, and only when a voice was chosen

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				let response: IDataObject;
				let binary: IBinaryKeyData | undefined;

				if (resource === 'document' && operation === 'extract') {
					const template = parseJson(this.getNodeParameter('template', i), 'Template', i);
					const input = this.getNodeParameter('input', i) as string;
					const options = this.getNodeParameter('extractOptions', i, {}) as IDataObject;
					const body: IDataObject = { template };
					if (options.instructions) body.instructions = options.instructions;

					if (input === 'image') {
						const field = this.getNodeParameter('binaryPropertyName', i) as string;
						const image = this.helpers.assertBinaryData(i, field);
						if (!IMAGE_TYPES.includes(image.mimeType)) {
							throw new NodeOperationError(
								this.getNode(),
								`The binary field '${field}' is ${image.mimeType}; send a JPEG or PNG image (for a PDF, extract its text first and use the Text input)`,
								{ itemIndex: i },
							);
						}
						const buffer = await this.helpers.getBinaryDataBuffer(i, field);
						body.image = `data:${image.mimeType};base64,${buffer.toString('base64')}`;
					} else {
						body.text = this.getNodeParameter('documentText', i) as string;
					}

					if (typeof body.text === 'string' && body.text.length > PLAIN_LIMIT) {
						const job = await call('POST', '/v1/extract/jobs', body);
						const deadline = Date.now() + Number(options.maxWait ?? 900) * 1000;
						response = job;
						while (Date.now() < deadline) {
							await sleep(5000);
							response = await call('GET', String(job.poll));
							if (response.status !== 'running') break;
						}
						if (response.status === 'failed') {
							throw new NodeOperationError(
								this.getNode(),
								`The document couldn't be extracted: ${String(response.error)}`,
								{
									itemIndex: i,
									description:
										'Check the template and the text, or send the document in smaller sections. Long documents are split into parts; this one had none that could be extracted.',
								},
							);
						}
					} else {
						response = await call('POST', '/v1/extract', body);
					}
				} else if (resource === 'text' && operation === 'decide') {
					const raw = this.getNodeParameter('state', i) as string;
					let state: string | IDataObject = raw;
					if (raw.trim().startsWith('{')) {
						try {
							state = JSON.parse(raw) as IDataObject;
						} catch {
							state = raw;
						}
					}
					const questions = parseJson(this.getNodeParameter('questions', i), 'Questions', i);
					response = await call('POST', '/v1/decide', { state, questions });
				} else if (resource === 'text' && operation === 'detectLanguage') {
					const segments = this.getNodeParameter('segments', i, false) as boolean;
					const expected = segments
						? (this.getNodeParameter('expectedLanguages', i, '') as string)
								.split(',')
								.map((l) => l.trim())
								.filter(Boolean)
						: [];
					response = await call('POST', '/v1/language-id', {
						text: this.getNodeParameter('text', i) as string,
						mode: this.getNodeParameter('mode', i) as string,
						...(segments ? { segments } : {}),
						...(expected.length ? { languages: expected } : {}),
					});
				} else if (resource === 'text' && operation === 'restoreDiacritics') {
					response = await call('POST', '/v1/diacritize', {
						text: this.getNodeParameter('text', i) as string,
						language: this.getNodeParameter('language', i) as string,
					});
				} else if (resource === 'text' && operation === 'generateQuestions') {
					const questionLanguage = (
						this.getNodeParameter('questionLanguage', i, '') as string
					).trim();
					response = await call('POST', '/v1/questions/generate', {
						passage: this.getNodeParameter('text', i) as string,
						n: this.getNodeParameter('autoCount', i, false)
							? 'auto'
							: (this.getNodeParameter('n', i) as number),
						...(questionLanguage ? { question_language: questionLanguage } : {}),
					});
				} else if (resource === 'speech' && operation === 'generate') {
					const text = this.getNodeParameter('speechText', i) as string;
					const language = this.getNodeParameter('speechLanguage', i) as string;
					const voice = (this.getNodeParameter('voice', i, '') as string).trim();
					const options = this.getNodeParameter('speechOptions', i, {}) as IDataObject;
					const format = String(options.format ?? 'mp3');
					let model = String(options.model ?? 'auto');
					if (model === 'auto') {
						let mini =
							MINI_LANGUAGES.includes(language) &&
							!voice.startsWith('voice_') &&
							!/<[a-z]+>/.test(text);
						if (mini && voice) {
							miniVoices ??= Object.values(
								voicesOf(await call('GET', '/v1/models'), SPEECH_MINI),
							).flat();
							mini = miniVoices.includes(voice);
						}
						model = mini ? SPEECH_MINI : SPEECH_30;
					}
					const { audio, ...about } = await call('POST', '/v1/speech', {
						text,
						language,
						model,
						format,
						...(voice ? { voice } : {}),
					});
					response = about;
					binary = {
						[String(options.binaryField || 'data')]: await this.helpers.prepareBinaryData(
							Buffer.from(String(audio), 'base64'),
							`speech.${format}`,
							format === 'wav' ? 'audio/wav' : 'audio/mpeg',
						),
					};
				} else if (resource === 'teaching') {
					const language =
						(this.getNodeParameter('teachingLanguage', i, '') as string).trim() || 'English';
					if (operation === 'generateExam') {
						response = await call('POST', '/v1/questions/exam', {
							source: this.getNodeParameter('source', i) as string,
							subject: (this.getNodeParameter('subject', i, '') as string).trim() || 'General',
							type: this.getNodeParameter('questionType', i) as string,
							n: this.getNodeParameter('examCount', i) as number,
							difficulty: this.getNodeParameter('difficulty', i) as string,
							language,
						});
					} else if (operation === 'generateQuiz') {
						response = await call('POST', '/v1/questions/quiz', {
							lesson: parseJson(this.getNodeParameter('lesson', i), 'Lesson', i),
							quiz: this.getNodeParameter('quiz', i) as string,
							items: parseJson(this.getNodeParameter('quizItems', i), 'Items', i),
							language,
						});
					} else {
						response = await call('POST', '/v1/questions/coach', {
							draft: this.getNodeParameter('draft', i) as string,
							age: this.getNodeParameter('age', i) as string,
							language,
						});
					}
				} else {
					throw new NodeOperationError(
						this.getNode(),
						`Unknown operation ${resource}/${operation}`,
						{
							itemIndex: i,
						},
					);
				}

				returnData.push({ json: response, ...(binary ? { binary } : {}), pairedItem: { item: i } });
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
					continue;
				}
				if (error instanceof NodeOperationError) {
					throw new NodeOperationError(this.getNode(), error, { itemIndex: i });
				}
				throw new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
			}
		}

		return [returnData];
	}
}
