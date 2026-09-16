// Shared across background, content, and popup scripts
export interface JobData {
  title: string;
  company: string;
  description: string;
  url: string;
}

export interface FieldLogEntry {
  fieldName: string;
  fieldType: string;
  fieldLabel: string;
  fieldHint: string;
  filled: boolean;
  value: string | null;
  reason: string | null;
  generatedByAI?: boolean;
  confidence?: number;
  // Set only for AI-generated text/textarea answers whose read-back check
  // found the value didn't stick (e.g. reverted by a controlled-component re-render).
  status?: 'unconfirmed';
  // Identifies this field in the sidebar's per-field Refill registry (content.ts).
  // Absent for field types Refill doesn't cover yet (custom-select/React-Select
  // dropdowns, Workday cascading country/state — see refillField in content.ts).
  refillId?: number;
}

export interface FormLogEntry {
  jobTitle: string;
  company: string;
  boardType: string;
  timestamp: string;
  url: string;
  jobDescription: boolean;
  fields: FieldLogEntry[];
  summary: {
    totalFields: number;
    filled: number;
    failed: number;
    successRate: number;
  };
}

export interface PersonalQA {
  id: string;
  question: string;
  answer: string;
  addedAt: number;
}

// "Collected Input" — answers captured from real applications (manual fill-ins on
// needs_input fields, or edits to an AI-generated answer), distinct from the
// hand-curated jae_qa_bank. Active feeds generation prompts; Pending is a review
// queue that only reaches Active when the user explicitly promotes an entry.
export interface CollectedAnswer {
  id: string;
  question: string;
  answer: string;
  source: 'manual' | 'ai-edit';
  createdAt: number;
  updatedAt: number;
}

export interface CollectedPendingAnswer extends CollectedAnswer {
  capturedAt: number;
  // Set at capture time if the normalized question already matches an entry in
  // jae_collected_active — surfaced during Pending review, doesn't block capture.
  matchesActive?: boolean;
}

export interface Project {
  name: string;
  startDate: string;
  endDate: string;
  isPresent: boolean;
  description: string;
  techStack: string;
  url?: string;
}

export interface WorkHistory {
  jobTitle: string;
  company: string;
  // Where the role was based, e.g. "Austin, TX". Workday marks this required on
  // every work-experience block (confirmed live 2026-09-15), and without it the
  // application cannot be submitted — previously it had to be guessed from the
  // company name. Optional so resumes saved before this field existed still load.
  location?: string;
  startDate: string;
  endDate: string;
  isPresent: boolean;
  description: string;
  achievements: string;
}

export interface Education {
  school: string;
  degree: string;
  fieldOfStudy: string;
  // Year/month study began. Workday's education block has a required "From"
  // alongside the graduation date; storing only graduationDate meant the start
  // year had to be inferred from typical degree length. Optional for the same
  // backward-compatibility reason as WorkHistory.location.
  startDate?: string;
  graduationDate: string;
}

export interface Skills {
  backend: string;
  frontend: string;
  databases: string;
  devops: string;
  other: string;
}

export interface PersonalInfo {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  location: {
    city: string;
    state: string;
    country: string;
    addressLine1?: string;
    zipCode?: string;
  };
  preferredName?: string;
  willingToRelocate: boolean;
  ableToCommute: boolean;
  currentlyEmployed: boolean;
  workAuthorization?: boolean;   // legally authorized to work in target country
  requiresSponsorship?: boolean; // needs visa sponsorship now or in the future
  phoneDeviceType?: 'mobile' | 'landline' | ''; // some ATS (Workday) ask for this alongside the number
}

export interface ComplianceAnswers {
  workAuthorization: {
    isAuthorized: boolean;
    requiresSponsorshipNow: boolean;
    requiresSponsorshipFuture: boolean;
  };
  veteranStatus:
    | 'not_a_veteran'
    | 'protected_veteran'
    | 'disabled_veteran'
    | 'recently_separated_veteran'
    | 'active_duty_wartime_veteran'
    | 'armed_forces_medal_veteran'
    | 'prefer_not_to_say';
  disabilityStatus:
    | 'yes_have_disability'
    | 'no_disability'
    | 'prefer_not_to_say';
  genderIdentity:
    | 'male'
    | 'female'
    | 'non_binary'
    | 'prefer_not_to_say'
    | 'self_describe';
  genderSelfDescribe?: string;
  raceEthnicity:
    | 'american_indian_alaskan_native'
    | 'asian'
    | 'black_african_american'
    | 'hispanic_latino'
    | 'white'
    | 'native_hawaiian_pacific_islander'
    | 'two_or_more_races'
    | 'prefer_not_to_say';
  isHispanicLatino?: boolean;
  lgbtqIdentity?: 'heterosexual' | 'gay_lesbian' | 'bisexual' | 'prefer_not_to_say' | null;
}

export interface OnlinePresence {
  portfolioUrl?: string;
  githubUrl?: string;
  linkedinUrl?: string;
}

export interface VoluntaryDisclosure {
  wantToDisclose: boolean;
  gender?: string;
  hispanicLatino?: string;  // 'yes' | 'no' | 'prefer_not_to_say'
  race?: string;            // EEOC race/ethnicity selection (stored as display text)
  veteranStatus?: string;   // stored as display text, e.g. "Not a Protected Veteran"
  disabilityStatus?: 'yes' | 'no' | 'prefer_not_to_say';
}

export interface CommonQuestions {
  expectedSalary?: string;
  yearsOfLeadership?: string;
  noticePeriod?: string;
  availableStartDate?: string;
  willingToTravel?: boolean;
}

export interface ResumeData {
  personal: PersonalInfo;
  workHistory: WorkHistory[];
  education: Education[];
  skills: Skills;
  profileSummary?: string;
  onlinePresence?: OnlinePresence;
  voluntaryDisclosure?: VoluntaryDisclosure; // kept for backward compat; superseded by compliance
  compliance?: ComplianceAnswers;
  commonQuestions?: CommonQuestions;
  projects?: Project[];
  lastUpdated?: string;
}

export interface FormFilledField {
  fieldName: string;
  fieldLabel: string;
  fieldType: string;
  valueInjected: string;
}

export interface FormFailedField {
  fieldName: string;
  fieldLabel: string;
  fieldType: string;
  reason: string;
}

export interface FormFillingResult {
  jobTitle: string;
  company: string;
  appliedDate: string;
  fieldsFilled: FormFilledField[];
  fieldsFailed: FormFailedField[];
  stats: {
    totalFields: number;
    filledCount: number;
    failedCount: number;
    successRate: number;
  };
}
