// app/dashboard/page.tsx
'use client';
import { useEffect, useState, useCallback, useRef, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Dialog, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import ProductLinkModal from '@/components/ui/ProductLinkModal';
import AIPersonaBuilderModal from '@/components/ui/AIPersonaBuilderModal';
import { mapGeneratedPersonaToPersonality } from '@/lib/persona/generatedPersona';
import {
  PERSONA_SKILL_KEYS,
  normalizePersonaSkills,
  splitPersonaSkills,
  type PersonaSkills,
} from '@/lib/persona/personaSkills';
import AddValueModal from '@/components/ui/AddValueModal';
import EditValueModal from '@/components/ui/EditValueModal';

import { useI18n } from '@/hooks/useI18n';
import LanguageSwitcher from '@/components/LanguageSwitcher';
import Footer from '@/components/Footer';
import { TelegramIntegrationPanel } from '@/components/dashboard/TelegramIntegrationPanel';
import { DashboardSideMenu } from '@/components/dashboard/DashboardSideMenu';
import { authedFetch } from '@/lib/auth/authedFetch';
import { AiTransparencySwitch } from '@/components/dashboard/AiTransparencySwitch';
import { parseDashboardView, withDashboardView, type DashboardView } from '@/lib/dashboard/dashboardView';
import { startTelegramStatusLoad, type TelegramStatus } from '@/lib/dashboard/telegramStatus';
import {
  LEGACY_INSTAGRAM_KEY,
  instagramStorageKey,
  resolveInstagramConnection,
} from '@/lib/dashboard/instagramConnection';

import isEqual from 'lodash.isequal';
import { applyDocumentLocale } from '@/config/i18n';

// Define a type for personality with childhoodExperiences having a proper index signature
// Example:
type Personality = {
  name: string;
  description: string;
  systemPrompt?: string;
  childhoodExperiences: { [key: string]: string[] };
  emotionalTriggers: string[];
  characterTraits: string[];
  positiveTraits: {
    socialCommunicative: string[];
    professionalCognitive: string[];
    personalIntrinsic: string[];
  };
  negativeTraits: string[];
  areasOfInterest: string[];
  communicationStyle: {
    tone: string;
    wordChoice: string;
    responsePatterns: string;
    humor: {
      humorEnabled: boolean;
      humorTypes: string[];
      humorIntensity: string;
      humorExclusionTopics: string[];
    };
  };
  delayMin?: number;
  delayMax?: number;
  userId?: string;
  transparencyMode?: boolean;
  skills?: PersonaSkills;
};

// New type for the complete persona data structure
type PersonaData = {
  personality: Personality;
  productLinks: Array<{
    id: string;
    url: string;
    actionType: string;
    sendingBehavior: string;
  }>;
  transparencyMode?: boolean;
  skills?: PersonaSkills;
};

function DashboardContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const isTestMode =
    process.env.NEXT_PUBLIC_TEST_MODE === '1' ||
    process.env.NEXT_PUBLIC_TEST_MODE === 'true';
  
  // All hooks must be called before any return or conditional return
  // Initial state: flat structure
  const [personality, setPersonality] = useState<Personality>({
    name: '',
    description: '',
    systemPrompt: '',
    childhoodExperiences: {
      personalDevelopment: [],
      sexuality: [],
      generalExperiences: [],
      socialEnvironmentFriendships: [],
      educationLearning: [],
      familyRelationships: []
    },
    emotionalTriggers: [],
    characterTraits: [],
    positiveTraits: {
      socialCommunicative: [],
      professionalCognitive: [],
      personalIntrinsic: []
    },
    negativeTraits: [],
    areasOfInterest: [],
    communicationStyle: {
      tone: '',
      wordChoice: '',
      responsePatterns: '',
      humor: {
        humorEnabled: false,
        humorTypes: [],
        humorIntensity: '',
        humorExclusionTopics: []
      }
    },
    delayMin: 5,
    delayMax: 10,
    transparencyMode: true
  });
  
  // Product links state with enhanced structure
  const [productLinks, setProductLinks] = useState<Array<{
    id: string;
    url: string;
    actionType: string;
    sendingBehavior: string;
  }>>([]);
  
  // Locale state for internationalization
  const [currentLocale, setCurrentLocale] = useState('en');
  const [userId, setUserId] = useState<string>('');
  
  const { t, tCommon } = useI18n(currentLocale);
  
  const [dmSettings, setDmSettings] = useState({
    active: false,
    duration: { from: '09:00', until: '22:00' },
    productLinks: [] as Array<{
      id: string;
      url: string;
      actionType: string;
      sendingBehavior: string;
    }>,
    transparencyMode: false,
  });
  const [instagramConnected, setInstagramConnected] = useState<boolean | null>(null);
  const view = parseDashboardView(searchParams.get('view'));
  const setView = (next: DashboardView) => {
    window.history.replaceState(null, '', withDashboardView(window.location.href, next));
  };
  const [telegramStatus, setTelegramStatus] = useState<TelegramStatus>('loading');
  const [telegramStatusReload, setTelegramStatusReload] = useState(0);
  const [telegramMounted, setTelegramMounted] = useState(false);
  const [simulatingWebhook, setSimulatingWebhook] = useState(false);
  const [personas, setPersonas] = useState<{id: string, name: string, active?: boolean, transparencyMode?: boolean}[]>([]);
  const [selectedPersonaId, setSelectedPersonaId] = useState<string>('');
  const [transparencySaving, setTransparencySaving] = useState(false);
  const [personaMessageCount, setPersonaMessageCount] = useState<number | null>(null);
  const [personaMessageCountLoading, setPersonaMessageCountLoading] = useState(false);
  const [loadingAI, setLoadingAI] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  // AI Template daily limit state
  const [aiTemplateCount, setAiTemplateCount] = useState(0);
  const [lastAiTemplateDate, setLastAiTemplateDate] = useState<string>('');
  
  // Subscription state
  const [isProUser, setIsProUser] = useState(false);
  const [billingUsage, setBillingUsage] = useState<{
    plan: string;
    messagesReceived: number;
    messagesSent: number;
    creditsUsed: number;
    creditsTotal: number;
    creditsRemaining: number;
    apiCostMicros: number;
    apiBudgetMicros: number;
  } | null>(null);
  // Unsaved changes dialog hooks
  const [lastLoadedPersona, setLastLoadedPersona] = useState<typeof personality>(personality);
  const [pendingPersonaId, setPendingPersonaId] = useState<string | null>(null);
  // Review #17: DM autorespond switch is server state (loaded + saved via /api/autorespond-settings).
  const [autorespondLoaded, setAutorespondLoaded] = useState(false);
  const [autorespondSaving, setAutorespondSaving] = useState(false);
  const [autorespondStatus, setAutorespondStatus] = useState<{ kind: 'saved' | 'error'; text: string } | null>(null);
  // Review #18: id of the persona whose data is currently in the form (prevents reload-over-edits).
  const loadedPersonaIdRef = useRef<string>('');
  // Review #19: latest-value refs + save serialization (see handleSavePersona).
  const personalityRef = useRef(personality);
  const productLinksRef = useRef(productLinks);
  const currentPersonaIdRef = useRef<string | null>(null);
  const saveInFlightRef = useRef<Promise<void> | null>(null);
  const saveQueuedRef = useRef(false);
  const [showUnsavedDialog, setShowUnsavedDialog] = useState(false);
  const [currentPersonaId, setCurrentPersonaId] = useState<string | null>(null);
  const [userDropdownOpen, setUserDropdownOpen] = useState(false);
  const [userEmail, setUserEmail] = useState<string>('');
  const userDropdownRef = useRef<HTMLDivElement>(null);
  




  // Delete confirmation dialog state
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [personaToDelete, setPersonaToDelete] = useState<{id: string, name: string} | null>(null);

  // Product link modal state
  const [productLinkModalOpen, setProductLinkModalOpen] = useState(false);
  const [aiPersonaBuilderModalOpen, setAiPersonaBuilderModalOpen] = useState(false);
  const [editingProductLink, setEditingProductLink] = useState<{
    id: string;
    url: string;
    actionType: string;
    sendingBehavior: string;
  } | null>(null);

  // AddValueModal state
  const [addValueModalOpen, setAddValueModalOpen] = useState(false);
  const [addValueModalConfig, setAddValueModalConfig] = useState<{
    title: string;
    placeholder: string;
    onSave: (value: string) => void;
  } | null>(null);

  // EditValueModal state
  const [editValueModalOpen, setEditValueModalOpen] = useState(false);
  const [editingValue, setEditingValue] = useState<{
    section: string;
    index: number;
    oldValue: string;
    title: string;
    placeholder: string;
  } | null>(null);

  // Helper function to check if a persona is empty (has no meaningful content)
  const isPersonaEmpty = (persona: typeof personality): boolean => {
    return (
      !persona.name.trim() &&
      !persona.description.trim() &&
      Object.values(persona.childhoodExperiences).every(experiences => experiences.length === 0) &&
      persona.emotionalTriggers.length === 0 &&
      persona.characterTraits.length === 0 &&
      Object.values(persona.positiveTraits).every(traits => traits.length === 0) &&
      persona.negativeTraits.length === 0 &&
      persona.areasOfInterest.length === 0 &&
      !persona.communicationStyle.tone.trim() &&
      !persona.communicationStyle.wordChoice.trim() &&
      !persona.communicationStyle.responsePatterns.trim() &&
      !persona.communicationStyle.humor.humorIntensity.trim() &&
      persona.communicationStyle.humor.humorTypes.length === 0 &&
      persona.communicationStyle.humor.humorExclusionTopics.length === 0
    );
  };





  // Helper function to convert old string-based product links to new structure
  const convertProductLinks = (links: (string | { id?: string; url: string; actionType?: string; sendingBehavior?: string })[]): Array<{
    id: string;
    url: string;
    actionType: string;
    sendingBehavior: string;
  }> => {
    if (!Array.isArray(links)) return [];
    
    return links.map((link, index) => {
      if (typeof link === 'string') {
        // Convert old string format to new structure
        return {
          id: `legacy-${index}-${Date.now()}`,
          url: link,
          actionType: 'buy',
          sendingBehavior: 'proactive'
        };
      } else if (link && typeof link === 'object' && link.url) {
        // Already in new format
        return {
          id: link.id || `link-${index}-${Date.now()}`,
          url: link.url,
          actionType: link.actionType || 'buy',
          sendingBehavior: link.sendingBehavior || 'proactive'
        };
      } else {
        // Invalid link, skip
        return null;
      }
    }).filter(Boolean) as Array<{
      id: string;
      url: string;
      actionType: string;
      sendingBehavior: string;
    }>;
  };





  // Check user subscription status
  const checkUserSubscription = useCallback(async () => {
    if (!userId) return;
    try {
      const res = await authedFetch(`/api/subscription?userId=${userId}`);
      if (res.ok) {
        const data = await res.json();
        console.log('Subscription data:', data);
        setIsProUser(data.isPro || false);
      } else {
        console.error('Failed to fetch subscription data:', res.status);
        setIsProUser(false);
      }
    } catch (error) {
      console.error('Error checking subscription:', error);
      setIsProUser(false);
    }
  }, [userId]);

  const fetchBillingUsage = useCallback(async () => {
    if (!userId) return;
    try {
      const res = await authedFetch(`/api/billing/usage?userId=${userId}`);
      if (!res.ok) return;
      const data = await res.json();
      setBillingUsage({
        plan: String(data.plan || 'free'),
        messagesReceived: Number(data.messagesReceived || 0),
        messagesSent: Number(data.messagesSent || 0),
        creditsUsed: Number(data.creditsUsed || 0),
        creditsTotal: Number(data.creditsTotal || 0),
        creditsRemaining: Number(data.creditsRemaining || 0),
        apiCostMicros: Number(data.apiCostMicros || 0),
        apiBudgetMicros: Number(data.apiBudgetMicros || 0),
      });
    } catch (error) {
      console.error('Error loading billing usage:', error);
    }
  }, [userId]);

  const handleActivatePersona = async (id: string) => {
    try {
      // Get userId from session
      const { createClient } = await import('@/lib/auth/supabaseClient.client');
      const supabase = createClient();
      
      const { data, error } = await supabase.auth.getSession();
      if (error || !data.session?.user?.id) {
        alert(t('dashboard.noUserLoggedIn'));
        return;
      }
      const userId = data.session.user.id;
      
      // Find the current persona to determine if we're activating or deactivating
      const currentPersona = personas.find(p => p.id === id);
      if (!currentPersona) {
        console.error('Persona not found for activation toggle');
        return;
      }
      
      // If the persona is already active, deactivate it (set active to false)
      // If the persona is not active, activate it (set active to true)
      const newActiveStatus = !currentPersona.active;
      
      const res = await authedFetch('/api/set-active-persona', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          personaId: id, 
          userId, 
          active: newActiveStatus 
        }),
      });
      
      if (!res.ok) {
        throw new Error(`HTTP error! status: ${res.status}`);
      }
      
      // Update the local state immediately for better UX
      setPersonas(prevPersonas => 
        prevPersonas.map(p => 
          p.id === id 
            ? { ...p, active: newActiveStatus }
            : p.active === true 
              ? { ...p, active: false } // Deactivate all other personas
              : p
        )
      );
      
    } catch (err) {
      console.error('Error setting active persona:', err);
      alert('Fehler beim Aktivieren/Deaktivieren der Persona.');
    }
  };

  // AI transparency: on = the persona presents itself as an AI assistant, off = it answers as
  // the persona itself (see buildSystemPrompt). A missing value counts as on.
  const handleToggleTransparency = async (id: string) => {
    if (transparencySaving) return;
    const currentPersona = personas.find(p => String(p.id) === String(id));
    if (!currentPersona) {
      console.error('Persona not found for transparency toggle');
      return;
    }
    const next = !(currentPersona.transparencyMode ?? true);

    setTransparencySaving(true);
    try {
      const res = await authedFetch('/api/toggle-transparency-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ personaId: id, transparencyMode: next }),
      });
      if (!res.ok) {
        throw new Error(`HTTP error! status: ${res.status}`);
      }

      setPersonas(prevPersonas =>
        prevPersonas.map(p => (String(p.id) === String(id) ? { ...p, transparencyMode: next } : p))
      );
      // The form holds its own copy and sends it with every persona save (e.g. the delay fields
      // save on blur). Keep it in step, or the next save would write the old value back.
      if (loadedPersonaIdRef.current === String(id)) {
        setPersonality(prev => ({ ...prev, transparencyMode: next }));
        setLastLoadedPersona(prev => ({ ...prev, transparencyMode: next }));
      }
    } catch (err) {
      console.error('Error toggling transparency mode:', err);
      alert(t('dashboard.saveError'));
    } finally {
      setTransparencySaving(false);
    }
  };

  // Fetch personas from API
  const fetchPersonas = useCallback(async () => {
    try {
      console.log('Fetching personas...');
      // Add cache-busting parameter to ensure fresh data
      const timestamp = Date.now();
      
      // Get userId for filtering
      let userId = '';
      try {
        const { createClient } = await import('@/lib/auth/supabaseClient.client');
        const supabase = createClient();
        const { data } = await supabase.auth.getSession();
        userId = data.session?.user?.id || '';
      } catch (error) {
        console.error('Error getting userId:', error);
      }
      
      const res = await authedFetch(`/api/list-personas?t=${timestamp}&userId=${userId}`);
      if (res.ok) {
        const data = await res.json();
        console.log('Raw personas data:', data);
        console.log('Raw personas data.personas:', data.personas);
        console.log('Raw personas data.personas details:', JSON.stringify(data.personas, null, 2));
        
        // Filter out any null or invalid personas
        const validPersonas = (data.personas || []).filter((persona: {id: string, name: string, active?: boolean, transparencyMode?: boolean}) => 
          persona && persona.id && persona.name && persona.id !== null && persona.name !== null
        );
        
        // For now, use all valid personas without individual verification
        // The verification was causing issues with newly created personas
        const verifiedPersonas = validPersonas;
        console.log('Valid personas:', validPersonas);
        console.log('Verified personas:', verifiedPersonas);
        console.log('Valid personas with active status:', verifiedPersonas.map((p: {id: string, name: string, active?: boolean, transparencyMode?: boolean}) => ({ id: p.id, name: p.name, active: p.active, transparencyMode: p.transparencyMode })));
        console.log('Valid personas full details:', JSON.stringify(verifiedPersonas, null, 2));
        setPersonas(verifiedPersonas);

        // Keep an existing valid selection; otherwise auto-select a valid persona.
        setSelectedPersonaId((previousSelectedPersonaId) => {
          if (validPersonas.length === 0) {
            setCurrentPersonaId(null);
            return '';
          }

          const hasPreviousSelection = previousSelectedPersonaId
            ? validPersonas.some(
                (persona: { id: string }) => String(persona.id) === String(previousSelectedPersonaId)
              )
            : false;

          if (hasPreviousSelection) {
            setCurrentPersonaId(String(previousSelectedPersonaId));
            return String(previousSelectedPersonaId);
          }

          const fallbackPersona = validPersonas.find(
            (persona: { active?: boolean }) => Boolean(persona.active)
          ) ?? validPersonas[0];
          const fallbackPersonaId = String(fallbackPersona.id);
          setCurrentPersonaId(fallbackPersonaId);
          return fallbackPersonaId;
        });
      } else {
        console.error('Failed to fetch personas:', res.status, res.statusText);
        setPersonas([]);
        setSelectedPersonaId('');
        setCurrentPersonaId(null);
      }
    } catch (error) {
      console.error('Error fetching personas:', error);
      setPersonas([]);
      setSelectedPersonaId('');
      setCurrentPersonaId(null);
    }
  }, []);

  const fetchPersonaMessageCount = useCallback(async (personaId: string) => {
    if (!personaId) {
      setPersonaMessageCount(null);
      return;
    }
    try {
      setPersonaMessageCountLoading(true);
      const res = await authedFetch(`/api/instagram/persona-message-count?personaId=${personaId}`);
      if (!res.ok) {
        setPersonaMessageCount(null);
        return;
      }
      const data = await res.json();
      setPersonaMessageCount(typeof data?.count === 'number' ? data.count : null);
    } catch {
      setPersonaMessageCount(null);
    } finally {
      setPersonaMessageCountLoading(false);
    }
  }, []);

  // Fetch personas on mount
  useEffect(() => {
    // Clear any potential cached data and force fresh fetch
    const clearCacheAndFetch = async () => {
      // Clear any potential cached personas data
      if (typeof window !== 'undefined') {
        // Clear any potential cached API responses
        if ('caches' in window) {
          try {
            const cacheNames = await caches.keys();
            await Promise.all(
              cacheNames.map(cacheName => caches.delete(cacheName))
            );
          } catch (error) {
            console.log('Cache clearing not available:', error);
          }
        }
      }
      await fetchPersonas();
    };
    
    clearCacheAndFetch();
  }, [fetchPersonas]);

  // Refresh personas when returning to dashboard (e.g., after data deletion)
  useEffect(() => {
    const handleFocus = () => {
      fetchPersonas();
    };

    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [fetchPersonas]);

  // Check for refresh parameter and refresh personas
  useEffect(() => {
    const refreshParam = searchParams.get('refresh');
    if (refreshParam === 'true') {
      fetchPersonas();
      // Remove the refresh parameter from URL
      const url = new URL(window.location.href);
      url.searchParams.delete('refresh');
      window.history.replaceState({}, '', url.toString());
    }
  }, [searchParams, fetchPersonas]);

  // Refresh persona message counter when selection changes
  useEffect(() => {
    if (selectedPersonaId) {
      fetchPersonaMessageCount(selectedPersonaId);
    } else {
      setPersonaMessageCount(null);
    }
  }, [selectedPersonaId, fetchPersonaMessageCount]);

  // Check subscription status when userId is available
  useEffect(() => {
    if (userId) checkUserSubscription();
  }, [userId, checkUserSubscription]);

  useEffect(() => {
    if (userId) fetchBillingUsage();
  }, [userId, fetchBillingUsage]);

  // Check if user can generate AI template
  const canGenerateAITemplate = useCallback(() => {
    const today = new Date().toDateString();
    const dailyLimit = isProUser ? 10 : 2; // Pro users get 10, free users get 2
    return lastAiTemplateDate === today && aiTemplateCount < dailyLimit;
  }, [lastAiTemplateDate, aiTemplateCount, isProUser]);

  const handleAIPersonaGenerate = useCallback(async (prompt: string) => {
    // Check daily limit first
    if (!canGenerateAITemplate()) {
      alert(t('dashboard.aiTemplateLimit'));
      return;
    }

    setLoadingAI(true);
    console.log('Sending request to /api/generate-persona...');
    try {
      const res = await authedFetch('/api/generate-persona', { 
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt })
      });
      console.log('Received response from /api/generate-persona:', res);
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        if (errorData.safetyIssue) {
          throw new Error(errorData.message || `Content safety check failed: ${errorData.safetyIssue}`);
        }
        // 400 prompt too long, 401 signed out, 402 out of credits, 429 daily limit
        // `code` names the failing server stage. A 5xx without one did not come from the handler.
        const reason = errorData.message || errorData.error || 'Failed to generate persona';
        throw new Error(`${reason} (HTTP ${res.status}${errorData.code ? `, ${errorData.code}` : ''})`);
      }
      const data = await res.json();
      console.log('Parsed JSON from /api/generate-persona:', data);
      if (data && data.persona) {
        console.log('Mapping AI persona to dashboard structure...');
        
        // AI API now returns the exact same structure that gets saved
        const aiPersona = data.persona;
        console.log('AI Persona structure:', aiPersona);
        
        // The AI response is already in the correct Personality format
        // Just ensure all required fields are present with defaults
        const mappedPersonality = mapGeneratedPersonaToPersonality(aiPersona);
        
        console.log('Mapped personality:', mappedPersonality);
        console.log('Character Traits from AI:', mappedPersonality.characterTraits);
        console.log('Areas of Interest from AI:', mappedPersonality.areasOfInterest);
        console.log('Communication Style from AI:', mappedPersonality.communicationStyle);
        console.log('Humor from AI:', aiPersona?.communicationStyle?.humor);
        console.log('Mapped Humor:', mappedPersonality.communicationStyle.humor);
        console.log('Childhood Experiences from AI:', aiPersona?.childhoodExperiences);
        console.log('Mapped Childhood Experiences:', mappedPersonality.childhoodExperiences);
        console.log('Emotional Triggers from AI:', aiPersona?.emotionalTriggers);
        console.log('Mapped Emotional Triggers:', mappedPersonality.emotionalTriggers);
        
        setPersonality(mappedPersonality);
        console.log('Persona state updated with AI template.');
        
        // Clear currentPersonaId to ensure this is treated as a new persona
        setCurrentPersonaId(null);
        setSelectedPersonaId('');
        
        // Update daily limit counter
        const today = new Date().toDateString();
        const newCount = aiTemplateCount + 1;
        setAiTemplateCount(newCount);
        localStorage.setItem('aiTemplateLimit', JSON.stringify({ count: newCount, date: today }));
        
        // Close the modal after successful generation
        setAiPersonaBuilderModalOpen(false);
      } else {
        console.log('No persona found in response:', data);
      }
    } catch (err) {
      console.error('Fehler beim Generieren der KI-Persona:', err);
      alert('Fehler beim Generieren der KI-Persona.');
    } finally {
      setLoadingAI(false);
    }
  }, [aiTemplateCount, canGenerateAITemplate, t]);

  // Function to check if all chatbot fields are empty
  const areAllFieldsEmpty = useCallback(() => {
    // Check basic info
    if (personality.name?.trim() || personality.description?.trim() || personality.systemPrompt?.trim()) {
      return false;
    }

    // Check childhood experiences
    for (const section of Object.values(personality.childhoodExperiences || {})) {
      if (Array.isArray(section) && section.length > 0) {
        return false;
      }
    }

    // Check other arrays
    if (personality.emotionalTriggers?.length > 0 ||
        personality.characterTraits?.length > 0 ||
        personality.positiveTraits?.socialCommunicative?.length > 0 ||
        personality.positiveTraits?.professionalCognitive?.length > 0 ||
        personality.positiveTraits?.personalIntrinsic?.length > 0 ||
        personality.negativeTraits?.length > 0 ||
        personality.areasOfInterest?.length > 0) {
      return false;
    }

    // Check communication style
    if (personality.communicationStyle?.tone?.trim() ||
        personality.communicationStyle?.wordChoice?.trim() ||
        personality.communicationStyle?.responsePatterns?.trim()) {
      return false;
    }

    // Check humor settings
    if (personality.communicationStyle?.humor?.humorEnabled ||
        personality.communicationStyle?.humor?.humorTypes?.length > 0 ||
        personality.communicationStyle?.humor?.humorIntensity?.trim() ||
        personality.communicationStyle?.humor?.humorExclusionTopics?.length > 0) {
      return false;
    }

    // Check product links
    if (productLinks.length > 0) {
      return false;
    }

    return true;
  }, [personality, productLinks]);

  const handleSaveAsTemplate = useCallback(async () => {
    try {
      if (!personality.name.trim()) {
        alert('Please enter a persona name before saving as template.');
        return;
      }

      // Create the template data structure
      const templateData = {
        personality: {
          name: personality.name,
          description: personality.description,
          systemPrompt: personality.systemPrompt,
          childhoodExperiences: personality.childhoodExperiences,
          emotionalTriggers: personality.emotionalTriggers,
          characterTraits: personality.characterTraits,
          positiveTraits: personality.positiveTraits,
          negativeTraits: personality.negativeTraits,
          areasOfInterest: personality.areasOfInterest,
          communicationStyle: personality.communicationStyle,
          delayMin: personality.delayMin,
          delayMax: personality.delayMax
        }
      };

      // Create a safe filename from the persona name
      const safeName = personality.name
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
      
      const filename = `${safeName}.json`;

      // Call API to save the template
      const response = await authedFetch('/api/save-template', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          filename,
          data: templateData
        }),
      });

      if (!response.ok) {
        throw new Error('Failed to save template');
      }

      // No need to assign result if not used; just ensure the response is valid
      await response.json();
      alert(`Template saved successfully as ${filename} in the public folder!`);
      
    } catch (error) {
      // Log error for debugging purposes
      console.error('Error saving template:', error);
      alert('Failed to save template. Please try again.');
    }
  }, [personality]);

  const handleFillWithTemplate = useCallback(async () => {
    try {
      const res = await fetch('/template.json');
      if (!res.ok) throw new Error('Failed to load template.json');
      const data = await res.json();
      // Accept both {personality: {...}} and flat persona
      if (data.personality) {
        setPersonality({
          name: data.personality?.name || '',
          description: data.personality?.description || '',
          systemPrompt: data.personality?.systemPrompt || '',
          childhoodExperiences: data.personality?.childhoodExperiences || {
            personalDevelopment: [],
            sexuality: [],
            generalExperiences: [],
            socialEnvironmentFriendships: [],
            educationLearning: [],
            familyRelationships: []
          },
          emotionalTriggers: data.personality?.emotionalTriggers || [],
          characterTraits: data.personality?.characterTraits || [],
          positiveTraits: data.personality?.positiveTraits || {
            socialCommunicative: [],
            professionalCognitive: [],
            personalIntrinsic: []
          },
          negativeTraits: data.personality?.negativeTraits || [],
          areasOfInterest: data.personality?.areasOfInterest || [],
          communicationStyle: {
            tone: data.personality?.communicationStyle?.tone || '',
            wordChoice: data.personality?.communicationStyle?.wordChoice || '',
            responsePatterns: data.personality?.communicationStyle?.responsePatterns || '',
            humor: {
              humorEnabled: data.personality?.communicationStyle?.humor?.humorEnabled || false,
              humorTypes: data.personality?.communicationStyle?.humor?.humorTypes || [],
              humorIntensity: data.personality?.communicationStyle?.humor?.humorIntensity || '',
              humorExclusionTopics: data.personality?.communicationStyle?.humor?.humorExclusionTopics || []
            }
          },
          delayMin: data.personality?.delayMin || 5,
          delayMax: data.personality?.delayMax || 10,
          transparencyMode: data.personality?.transparencyMode ?? true
        });
      } else {
        setPersonality({
          name: data?.name || '',
          description: data?.description || '',
          systemPrompt: data?.systemPrompt || '',
          childhoodExperiences: data?.childhoodExperiences || {
            personalDevelopment: [],
            sexuality: [],
            generalExperiences: [],
            socialEnvironmentFriendships: [],
            educationLearning: [],
            familyRelationships: []
          },
          emotionalTriggers: data?.emotionalTriggers || [],
          characterTraits: data?.characterTraits || [],
          positiveTraits: data?.positiveTraits || {
            socialCommunicative: [],
            professionalCognitive: [],
            personalIntrinsic: []
          },
          negativeTraits: data?.negativeTraits || [],
          areasOfInterest: data?.areasOfInterest || [],
          communicationStyle: {
            tone: data?.communicationStyle?.tone || '',
            wordChoice: data?.communicationStyle?.wordChoice || '',
            responsePatterns: data?.communicationStyle?.responsePatterns || '',
            humor: {
              humorEnabled: data?.communicationStyle?.humor?.humorEnabled || false,
              humorTypes: data?.communicationStyle?.humor?.humorTypes || [],
              humorIntensity: data?.communicationStyle?.humor?.humorIntensity || '',
              humorExclusionTopics: data?.communicationStyle?.humor?.humorExclusionTopics || []
            }
          },
          delayMin: data?.delayMin || 5,
          delayMax: data?.delayMax || 10,
          transparencyMode: data?.transparencyMode ?? true
        });
      }
      console.log('Persona state filled from template.json');
    } catch (err) {
      alert('Fehler beim Laden der Vorlage.');
      console.error(err);
    }
  }, []);

  const handleInstagramLogin = async () => {
    try {
      const targetPath = '/api/instagram/auth';
      const params = new URLSearchParams();
      if (userId) {
        params.set('userId', userId);
      }

      params.set('mode', 'json');
      const authUrl = `${targetPath}?${params.toString()}`;
      const response = await authedFetch(authUrl, { method: 'GET' });

      if (response.status === 401) {
        throw new Error('Session expired. Please sign in again.');
      }
      if (response.status === 403) {
        throw new Error('User mismatch detected. Please reload and try again.');
      }
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload?.error || 'Instagram connect failed');
      }

      const payload = await response.json().catch(() => ({}));
      const location = payload?.redirectUrl;
      if (typeof location !== 'string' || location.length === 0) {
        throw new Error('Instagram redirect URL missing');
      }

      window.location.href = location;
    } catch (error) {
      alert(`Instagram Connect failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleSimulateWebhook = async () => {
    try {
      setSimulatingWebhook(true);
      const response = await authedFetch('/api/instagram/simulate-webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messageText: 'review test dm',
        }),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload?.details || payload?.error || 'Simulation failed');
      }

      alert('Test DM created successfully. You can now verify ingestion in the database.');
    } catch (error) {
      alert(`Test DM simulation failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSimulatingWebhook(false);
    }
  };



  // Click outside to close dropdown
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (userDropdownRef.current && !userDropdownRef.current.contains(event.target as Node)) {
        setUserDropdownOpen(false);
      }
    }

    if (userDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [userDropdownOpen]);

  // Get user email and ID on component mount
  useEffect(() => {
    const getUserData = async () => {
      try {
        const { createClient } = await import('@/lib/auth/supabaseClient.client');
        const supabase = createClient();
        
        const { data: { user } } = await supabase.auth.getUser();
        if (user?.email) {
          setUserEmail(user.email);
        }
        if (user?.id) {
          setUserId(user.id);
          
          // Load user's saved locale from database
          try {
            const response = await authedFetch(`/api/get-user-locale?userId=${user.id}`);
            if (response.ok) {
              const { locale } = await response.json();
              setCurrentLocale(locale);
              applyDocumentLocale(locale);
            }
          } catch (error) {
            console.error('Error loading user locale:', error);
          }
        }
      } catch (error) {
        console.error('Error getting user data:', error);
      }
    };
    getUserData();
  }, []);

  useEffect(() => {
    if (!userId) return;
    setTelegramStatus('loading');
    return startTelegramStatusLoad((url) => authedFetch(url), userId, setTelegramStatus);
  }, [userId, telegramStatusReload]);

  useEffect(() => {
    if (view === 'telegram') setTelegramMounted(true);
  }, [view]);

  // Check and initialize AI template daily limit
  useEffect(() => {
    const checkDailyLimit = () => {
      const today = new Date().toDateString();
      const stored = localStorage.getItem('aiTemplateLimit');
      
      if (stored) {
        const { count, date } = JSON.parse(stored);
        if (date === today) {
          setAiTemplateCount(count);
          setLastAiTemplateDate(date);
        } else {
          // Reset for new day
          setAiTemplateCount(0);
          setLastAiTemplateDate(today);
          localStorage.setItem('aiTemplateLimit', JSON.stringify({ count: 0, date: today }));
        }
      } else {
        // First time user
        setAiTemplateCount(0);
        setLastAiTemplateDate(today);
        localStorage.setItem('aiTemplateLimit', JSON.stringify({ count: 0, date: today }));
      }
    };

    checkDailyLimit();
  }, []);

  useEffect(() => {
    // Facebook/Meta OAuth can append "#_=_" after redirect; remove it to avoid route-state issues.
    if (typeof window !== 'undefined' && window.location.hash === '#_=_') {
      const cleanUrl = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState({}, '', cleanUrl);
    }
  }, []);

  useEffect(() => {
    if (!userId) return;
    const param = searchParams.get('instagramConnected');
    const instagramError = searchParams.get('instagramError');
    const scopedKey = instagramStorageKey(userId);
    const r = resolveInstagramConnection({
      param,
      stored: localStorage.getItem(scopedKey),
      legacy: localStorage.getItem(LEGACY_INSTAGRAM_KEY),
    });
    setInstagramConnected(r.connected);
    if (r.store === 'true') localStorage.setItem(scopedKey, 'true');
    else if (r.store === 'remove') localStorage.removeItem(scopedKey);
    if (r.removeLegacy) localStorage.removeItem(LEGACY_INSTAGRAM_KEY);
    if (r.consumeParams) {
      const url = new URL(window.location.href);
      url.searchParams.delete('instagramConnected');
      url.searchParams.delete('instagramError');
      window.history.replaceState(null, '', url.toString());
    }
    if (param === 'false' && instagramError) {
      alert(`Instagram connection failed: ${instagramError}`);
    }
  }, [searchParams, userId]);

  // The server's connection row for the signed-in user is the only source of truth.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await authedFetch(`/api/instagram/status?userId=${encodeURIComponent(userId)}`);
        if (cancelled) return;
        if (!res.ok) {
          console.warn('[instagram-status] dashboard request failed', { status: res.status });
          setInstagramConnected(false);
          return;
        }
        const data = (await res.json()) as { connected?: boolean };
        if (cancelled) return;
        const connected = Boolean(data.connected);
        setInstagramConnected(connected);
        // Keep the per-user browser hint in step, so a stale 'true' cannot flash on the next load.
        if (connected) localStorage.setItem(instagramStorageKey(userId), 'true');
        else localStorage.removeItem(instagramStorageKey(userId));
      } catch {
        if (!cancelled) {
          console.warn('[instagram-status] dashboard request failed', { reason: 'network_or_parse' });
          setInstagramConnected(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  // Review #19: saves read the LATEST form state through refs (never a stale render closure)
  // and are serialized: a save requested while one is in flight is coalesced into one follow-up
  // save. This prevents duplicate creates and out-of-order PATCHes overwriting newer edits.
  personalityRef.current = personality;
  productLinksRef.current = productLinks;
  currentPersonaIdRef.current = currentPersonaId;

  const performSavePersona = useCallback(async () => {
    const personalitySnapshot = personalityRef.current;
    const productLinksSnapshot = productLinksRef.current;
    const personaIdAtStart = currentPersonaIdRef.current;
    let savedPersonaId: string | null = personaIdAtStart;
    let userId: string = personalitySnapshot.userId ?? '';
    if (!userId) {
      const { createClient } = await import('@/lib/auth/supabaseClient.client');
      const supabase = createClient();
      const { data, error } = await supabase.auth.getSession();
      if (error || !data.session?.user?.id) {
        alert(t('dashboard.noUserLoggedIn'));
        return;
      }
      userId = data.session.user.id as string;
    }

    // Skills are stored next to the personality, never inside it: the personality is what the
    // reply prompt serialises (spec 5.2).
    const { personality: personalityFields, skills } = splitPersonaSkills(personalitySnapshot);
    const personaData: PersonaData = {
      personality: { ...personalityFields, userId },
      productLinks: productLinksSnapshot,
      transparencyMode: personalitySnapshot.transparencyMode,
      skills,
    };

    if (personaIdAtStart) {
      const res = await authedFetch('/api/edit-persona', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ personaId: personaIdAtStart, userId, data: personaData }),
      });
      if (!res.ok) throw new Error('Failed to edit persona');
      setSaveMessage(String(t('dashboard.personaUpdated') || 'AI-Chatbot updated!'));
    } else {
      const res = await authedFetch('/api/save-persona', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, data: personaData }),
      });
      const responseJson: { persona?: { id: string } } | null = await res.json().catch(() => null);
      if (!res.ok) throw new Error('Failed to save persona');
      setSaveMessage(String(t('dashboard.personaSaved') || 'AI-Chatbot saved!'));
      if (responseJson?.persona?.id && currentPersonaIdRef.current === personaIdAtStart) {
        // The form already holds the saved data: select the new persona before the list refresh
        // so fetchPersonas keeps it selected instead of auto-selecting (and loading) another one.
        const savedId = String(responseJson.persona.id);
        currentPersonaIdRef.current = savedId;
        savedPersonaId = savedId;
        loadedPersonaIdRef.current = savedId;
        setSelectedPersonaId(savedId);
        setCurrentPersonaId(savedId);
      }
    }

    // fetchPersonas keeps the existing selection, and the selection effect never reloads the
    // persona already in the form, so a list refresh cannot overwrite an active edit.
    await fetchPersonas();

    // Mark exactly the saved snapshot as clean; edits typed during the save stay "unsaved".
    if (savedPersonaId && loadedPersonaIdRef.current === savedPersonaId) {
      setLastLoadedPersona({ ...personalitySnapshot });
    }
  }, [fetchPersonas, t]);

  const handleSavePersona = useCallback(async () => {
    if (saveInFlightRef.current) {
      saveQueuedRef.current = true;
      return saveInFlightRef.current;
    }
    const run = (async () => {
      setSaving(true);
      setSaveMessage(null);
      try {
        do {
          saveQueuedRef.current = false;
          await performSavePersona();
        } while (saveQueuedRef.current);
      } catch (err) {
        saveQueuedRef.current = false;
        console.error('Error saving persona:', err);
        alert(t('dashboard.saveError'));
      } finally {
        saveInFlightRef.current = null;
        setSaving(false);
      }
    })();
    saveInFlightRef.current = run;
    return run;
  }, [performSavePersona, t]);

  useEffect(() => {
    if (checkingSession) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await authedFetch('/api/autorespond-settings');
        if (!res.ok) throw new Error(`status ${res.status}`);
        const data: { dmAutorespond: boolean } = await res.json();
        if (!cancelled) {
          setDmSettings((prev) => ({ ...prev, active: Boolean(data.dmAutorespond) }));
          setAutorespondLoaded(true);
        }
      } catch (error) {
        console.error('Failed to load autorespond settings:', error);
        if (!cancelled) setAutorespondStatus({ kind: 'error', text: t('dashboard.autorespondSaveFailed') });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkingSession]);

  const handleToggleDmAutorespond = useCallback(async () => {
    if (!autorespondLoaded || autorespondSaving) return;
    const next = !dmSettings.active;
    setDmSettings((prev) => ({ ...prev, active: next }));
    setAutorespondSaving(true);
    setAutorespondStatus(null);
    try {
      const res = await authedFetch('/api/autorespond-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dmAutorespond: next }),
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const data: { dmAutorespond: boolean } = await res.json();
      setDmSettings((prev) => ({ ...prev, active: Boolean(data.dmAutorespond) }));
      setAutorespondStatus({ kind: 'saved', text: t('dashboard.autorespondSaved') });
    } catch (error) {
      console.error('Failed to save autorespond setting:', error);
      setDmSettings((prev) => ({ ...prev, active: !next })); // revert to the server state
      setAutorespondStatus({ kind: 'error', text: t('dashboard.autorespondSaveFailed') });
    } finally {
      setAutorespondSaving(false);
    }
  }, [autorespondLoaded, autorespondSaving, dmSettings.active, t]);

  const loadPersonaById = useCallback(async (id: string) => {
    if (!id) return;
    try {
      const res = await authedFetch(`/api/get-persona?id=${id}`);
      if (res.ok) {
        const data: { persona?: PersonaData } = await res.json();
        if (data && data.persona && data.persona !== null) {
          console.log('Loading persona:', data.persona);
          
          // Handle both old and new persona structures for backward compatibility
          if (data.persona.personality) {
            // New structure with personality and productLinks
            const personaPersonality = {
              ...data.persona.personality,
              transparencyMode: data.persona.transparencyMode ?? true, // Default to true if not set
              skills: normalizePersonaSkills(data.persona.skills),
            };
            setPersonality(personaPersonality);
            setProductLinks(convertProductLinks(data.persona.productLinks || []));
            setLastLoadedPersona(personaPersonality);
          } else {
            // Old structure - treat the entire persona as personality data
            const oldPersonality = {
              ...data.persona as unknown as Personality,
              transparencyMode: data.persona.transparencyMode ?? true, // Default to true if not set
              skills: normalizePersonaSkills(data.persona.skills),
            };
            setPersonality(oldPersonality);
            setProductLinks([]);
            setLastLoadedPersona(oldPersonality);
          }
          
          loadedPersonaIdRef.current = String(id);
          setSelectedPersonaId(String(id));
          setCurrentPersonaId(String(id));
        } else {
          console.warn('No valid persona data received:', data);
          alert(t('dashboard.noValidPersonaData'));
          // Remove the orphaned persona from the list
          setPersonas(prevPersonas => prevPersonas.filter(p => p.id !== id));
        }
      } else if (res.status === 404) {
        console.error('Persona not found in database:', id);
        alert('This persona no longer exists in the database. It will be removed from the list.');
        // Remove the orphaned persona from the list
        setPersonas(prevPersonas => prevPersonas.filter(p => p.id !== id));
        setSelectedPersonaId('');
        setCurrentPersonaId(null);
      } else {
        console.error('Failed to fetch persona:', res.status, res.statusText);
        alert(t('dashboard.errorLoadingPersona'));
      }
    } catch (error) {
      console.error('Error loading persona:', error);
      alert(t('dashboard.errorLoadingPersona'));
    }
  }, [t]);

  // Load full persona when selectedPersonaId is set (e.g. from fetchPersonas auto-select)
  useEffect(() => {
    if (!selectedPersonaId || !personas.length) return;
    // Never reload over the form when this persona is already loaded (e.g. personas list refresh).
    if (selectedPersonaId === loadedPersonaIdRef.current) return;
    const persona = personas.find(p => String(p.id) === selectedPersonaId);
    if (persona) {
      loadPersonaById(selectedPersonaId);
    }
  }, [selectedPersonaId, personas, loadPersonaById]);

  useEffect(() => {
    let mounted = true;
    
    const checkSession = async () => {
      try {
        const { createClient } = await import('@/lib/auth/supabaseClient.client');
        const supabase = createClient();
        
        const { data } = await supabase.auth.getSession();
        if (!data.session && mounted) {
          router.replace('/');
        }
      } catch (error) {
        console.error('Error checking session:', error);
      } finally {
        if (mounted) {
          setCheckingSession(false);
        }
      }
    };
    
    checkSession();
    return () => { mounted = false; };
  }, [router]);

  if (checkingSession) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-blue-500" />
      </div>
    );
  }

  const NEW_PERSONA_OPTION_VALUE = '__new_persona__';

  // Make sure to install lodash.isequal: npm install lodash.isequal
  // Review #18: the selection changes only AFTER the unsaved-changes dialog is confirmed.
  const startNewPersona = () => {
    const emptyPersona: typeof personality = {
      name: '',
      description: '',
      systemPrompt: '',
      childhoodExperiences: {
        personalDevelopment: [],
        sexuality: [],
        generalExperiences: [],
        socialEnvironmentFriendships: [],
        educationLearning: [],
        familyRelationships: []
      },
      emotionalTriggers: [],
      characterTraits: [],
      positiveTraits: {
        socialCommunicative: [],
        professionalCognitive: [],
        personalIntrinsic: []
      },
      negativeTraits: [],
      areasOfInterest: [],
      communicationStyle: {
        tone: '',
        wordChoice: '',
        responsePatterns: '',
        humor: {
          humorEnabled: false,
          humorTypes: [],
          humorIntensity: '',
          humorExclusionTopics: []
        }
      },
      delayMin: 5,
      delayMax: 10
    };
    setPersonality(emptyPersona);
    setLastLoadedPersona(emptyPersona);
    loadedPersonaIdRef.current = '';
    setCurrentPersonaId(null);
    setSelectedPersonaId('');
    setProductLinks([]);
  };

  const applyPersonaSelection = async (id: string) => {
    if (id === NEW_PERSONA_OPTION_VALUE) {
      startNewPersona();
      return;
    }
    if (!id || id === 'null' || id === 'undefined') {
      console.warn('Invalid persona ID selected:', id);
      return;
    }
    await loadPersonaById(String(id)); // sets selected/current id only once loaded
  };

  const handlePersonaDropdownChange = async (id: string) => {
    // Only ask when the current form has meaningful, unsaved content.
    if (!isEqual(personality, lastLoadedPersona) && !isPersonaEmpty(personality)) {
      setPendingPersonaId(id);
      setShowUnsavedDialog(true);
      return;
    }
    await applyPersonaSelection(id);
  };

  const handleDeletePersona = () => {
    console.log('Delete button clicked!');
    console.log('selectedPersonaId:', selectedPersonaId, 'type:', typeof selectedPersonaId);
    console.log('personas:', personas);
    console.log('Persona IDs:', personas.map(p => ({ id: p.id, type: typeof p.id, name: p.name })));
    console.log('Full personas array:', JSON.stringify(personas, null, 2));
    
    if (!selectedPersonaId) {
      console.log('No selectedPersonaId, returning');
      return;
    }
    
    const persona = personas.find(p => {
      const match1 = p.id === selectedPersonaId;
      const match2 = p.id === String(selectedPersonaId);
      const match3 = String(p.id) === selectedPersonaId;
      console.log(`Comparing persona ${p.id} (${typeof p.id}) with selectedPersonaId ${selectedPersonaId} (${typeof selectedPersonaId}): match1=${match1}, match2=${match2}, match3=${match3}`);
      return match1 || match2 || match3;
    });
    console.log('Found persona:', persona);
    
    if (!persona) {
      console.log('No persona found, returning');
      return;
    }
    
    console.log('Setting persona to delete:', { id: selectedPersonaId, name: persona.name });
    console.log('Opening delete dialog');
    
    // Set the persona to delete and open the confirmation dialog
    setPersonaToDelete({ id: selectedPersonaId, name: persona.name });
    setDeleteDialogOpen(true);
  };

  const confirmDeletePersona = async () => {
    console.log('confirmDeletePersona called');
    console.log('personaToDelete:', personaToDelete);
    
    if (!personaToDelete) {
      console.log('No personaToDelete, returning');
      return;
    }
    
    try {
      console.log('Making delete API call to /api/delete-persona');
      console.log('Request body:', { id: personaToDelete.id });
      
      const res = await authedFetch(`/api/delete-persona`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: personaToDelete.id }),
      });
      
      console.log('Delete API response status:', res.status);
      console.log('Delete API response ok:', res.ok);
      
      if (!res.ok) {
        const errorText = await res.text();
        console.error('Delete API error response:', errorText);
        throw new Error(`Failed to delete persona: ${res.status} ${errorText}`);
      }
      
      // Refresh the personas list
      await fetchPersonas();
      
      // If the deleted persona was the current one, reset the form
      if (personaToDelete.id === currentPersonaId) {
        setPersonality({
          name: '',
          description: '',
          systemPrompt: '',
          childhoodExperiences: {
            personalDevelopment: [],
            sexuality: [],
            generalExperiences: [],
            socialEnvironmentFriendships: [],
            educationLearning: [],
            familyRelationships: []
          },
          emotionalTriggers: [],
          characterTraits: [],
          positiveTraits: {
            socialCommunicative: [],
            professionalCognitive: [],
            personalIntrinsic: [],
          },
          negativeTraits: [],
          areasOfInterest: [],
          communicationStyle: {
            tone: '',
            wordChoice: '',
            responsePatterns: '',
            humor: {
              humorEnabled: false,
              humorTypes: [],
              humorIntensity: '',
              humorExclusionTopics: [],
            },
          },
          delayMin: 5,
          delayMax: 10
        });
        setProductLinks([]);
        setCurrentPersonaId(null);
        setSelectedPersonaId('');
      }
      
      // Close the dialog and reset the persona to delete
      setDeleteDialogOpen(false);
      setPersonaToDelete(null);
      
    } catch (error) {
      console.error('Delete error:', error);
      alert(t('dashboard.deleteError'));
      setDeleteDialogOpen(false);
      setPersonaToDelete(null);
    }
  };

  // Product link modal handlers
  const handleAddProductLink = (productLink: { url: string; actionType: string; sendingBehavior: string }) => {
    const newLink = {
      id: Date.now().toString(),
      ...productLink
    };
    setProductLinks([...productLinks, newLink]);
  };

  const handleEditProductLink = (productLink: { id: string; url: string; actionType: string; sendingBehavior: string }) => {
    const newLinks = productLinks.map(link => 
      link.id === productLink.id ? productLink : link
    );
    setProductLinks(newLinks);
  };

  const handleOpenEditModal = (link: { id: string; url: string; actionType: string; sendingBehavior: string }) => {
    setEditingProductLink(link);
    setProductLinkModalOpen(true);
  };

  const handleOpenAddModal = () => {
    setEditingProductLink(null);
    setProductLinkModalOpen(true);
  };

  const handleCloseProductLinkModal = () => {
    setProductLinkModalOpen(false);
    setEditingProductLink(null);
  };

  // User dropdown functions
  const handleUserDropdownToggle = () => {
    setUserDropdownOpen(!userDropdownOpen);
  };

  const handleLogout = async () => {
    try {
      // Clear localStorage
      localStorage.clear();
      
      // Sign out from Supabase
      const { createClient } = await import('@/lib/auth/supabaseClient.client');
      const supabase = createClient();
      
      await supabase.auth.signOut();
      
      // Redirect to home page
      router.push('/');
    } catch (error) {
      console.error('Logout error:', error);
      // Still redirect even if there's an error
      router.push('/');
    }
  };

  const handleSettings = () => {
    router.push('/settings');
    setUserDropdownOpen(false);
  };

  const handleUpgrade = () => {
    router.push('/pricing?upgrade=1');
    setUserDropdownOpen(false);
  };

  // Function to open AddValueModal
  const openAddModal = (title: string, placeholder: string, onSave: (value: string) => void) => {
    setAddValueModalConfig({ title, placeholder, onSave });
    setAddValueModalOpen(true);
  };

  // Function to handle editing values
  const handleEditValue = (_oldValue: string, newValue: string) => {
    if (editingValue) {
      if (editingValue.section === 'characterTraits') {
        setPersonality(prev => ({
          ...prev,
          characterTraits: prev.characterTraits.map((item, idx) => 
            idx === editingValue.index ? newValue : item
          )
        }));
      } else if (editingValue.section === 'personalIntrinsic') {
        setPersonality(prev => ({
          ...prev,
          positiveTraits: {
            ...prev.positiveTraits,
            personalIntrinsic: prev.positiveTraits.personalIntrinsic.map((item, idx) => 
              idx === editingValue.index ? newValue : item
            )
          }
        }));
      } else if (editingValue.section === 'negativeTraits') {
        setPersonality(prev => ({
          ...prev,
          negativeTraits: prev.negativeTraits.map((item, idx) => 
            idx === editingValue.index ? newValue : item
          )
        }));
      } else if (editingValue.section === 'areasOfInterest') {
        setPersonality(prev => ({
          ...prev,
          areasOfInterest: prev.areasOfInterest.map((item, idx) => 
            idx === editingValue.index ? newValue : item
          )
        }));
      } else if (editingValue.section === 'emotionalTriggers') {
        setPersonality(prev => ({
          ...prev,
          emotionalTriggers: prev.emotionalTriggers.map((item, idx) => 
            idx === editingValue.index ? newValue : item
          )
        }));
      } else {
        // Handle childhood experiences
        setPersonality(prev => ({
          ...prev,
          childhoodExperiences: {
            ...prev.childhoodExperiences,
            [editingValue.section]: (prev.childhoodExperiences[editingValue.section as keyof typeof prev.childhoodExperiences] || []).map((item, idx) => 
              idx === editingValue.index ? newValue : item
            )
          }
        }));
      }
    }
  };


  return (
    <div className="min-h-screen p-4 md:p-6" style={{ background: 'linear-gradient(135deg, #1b1f2b, #2b2e47, #313c5c)' }}>
      <div className="flex flex-col items-center text-white rounded-2xl shadow-lg py-6 px-10 mb-8 relative" style={{ background: 'linear-gradient(135deg, #1b1f2b, #2a2f4d, #3f4d70, #654a74)' }}>
        {/* User Dropdown */}
        <div className="absolute top-6 right-8" ref={userDropdownRef}>
          <button
            type="button"
            onClick={handleUserDropdownToggle}
            aria-label={t('dashboard.a11y.accountMenu')}
            aria-haspopup="menu"
            aria-expanded={userDropdownOpen}
            className="flex items-center justify-center w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 text-white border border-white/20 transition-all duration-200"
          >
            <svg aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.5 20.25a8.25 8.25 0 1115 0v.25a.75.75 0 01-.75.75H5.25a.75.75 0 01-.75-.75v-.25z" />
            </svg>
          </button>
          
          {userDropdownOpen && (
            <div className="absolute right-0 mt-2 w-64 bg-white rounded-lg shadow-xl border border-gray-200 py-2 z-50">
              {/* User Info */}
              <div className="px-4 py-3 border-b border-gray-100">
                <p className="text-sm font-medium text-gray-900 truncate">{userEmail}</p>
                <p className="text-xs text-gray-500">{String(t('dashboard.userType') || 'rudolpho-chat User')}</p>
                {billingUsage && (
                  <div className="mt-2 text-xs text-gray-600 space-y-1">
                    <p>
                      Plan: <span className="font-semibold uppercase">{billingUsage.plan}</span>
                    </p>
                    <p>Messages received: {billingUsage.messagesReceived}</p>
                    <p>Messages sent: {billingUsage.messagesSent}</p>
                    <p>
                      Credits: {billingUsage.creditsUsed}/{billingUsage.creditsTotal}
                    </p>
                    <p>
                      API cost: {(billingUsage.apiCostMicros / 1_000_000).toFixed(2)} EUR / {(billingUsage.apiBudgetMicros / 1_000_000).toFixed(2)} EUR
                    </p>
                  </div>
                )}
              </div>
              
              {/* Menu Items */}
              <div className="py-1">
                {/* Language Switcher */}
                <div className="px-4 py-2 border-b border-gray-100">
                  <div className="text-xs text-gray-500 mb-2">Language / Sprache</div>
                  <LanguageSwitcher onLocaleChange={setCurrentLocale} userId={userId} />
                </div>
                
                <button
                  onClick={handleUpgrade}
                  className="w-full text-left px-4 py-2 text-sm text-indigo-700 hover:bg-indigo-50 flex items-center gap-3"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 18.75h-9A2.25 2.25 0 015.25 16.5v-9A2.25 2.25 0 017.5 5.25h9A2.25 2.25 0 0118.75 7.5v9a2.25 2.25 0 01-2.25 2.25z" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 12h7.5M12 8.25v7.5" />
                  </svg>
                  <div>
                    <div className="font-medium">Upgrade</div>
                    <div className="text-xs text-gray-500">Pro / Max</div>
                  </div>
                </button>

                <button
                  onClick={handleSettings}
                  className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 flex items-center gap-3"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.324.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.24-.438.613-.431.992a6.759 6.759 0 010 .255c-.007.378.138.75.43.99l1.005.828c.424.35.534.954.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.57 6.57 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.28c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.57 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.992a6.932 6.932 0 010-.255c.007-.378-.138-.75-.43-.99l-1.004-.828a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.087.22-.128.332-.183.582-.495.644-.869l.214-1.281z" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  </svg>
                  <div>
                    <div className="font-medium">{t('dashboard.settings')}</div>
                  </div>
                </button>
                
                <button
                  onClick={handleLogout}
                  className="w-full text-left px-4 py-2 text-sm text-red-600 hover:bg-red-50 flex items-center gap-3"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 9V5.25A2.25 2.25 0 0013.5 3h-6a2.25 2.25 0 00-2.25 2.25v13.5A2.25 2.25 0 007.5 21h6a2.25 2.25 0 002.25-2.25V15M12 9l-3 3m0 0l3 3m-3-3h12.75" />
                  </svg>
                  <div>
                    <div className="font-medium">{t('dashboard.logout')}</div>
                  </div>
                </button>
              </div>
            </div>
          )}
        </div>
        <h1 className="text-4xl font-extrabold tracking-wide">{String(t('dashboard.title') || 'Dashboard')}</h1>
        <p className="text-sm mt-2 opacity-80">{t(`dashboard.subtitle.${view}`)}</p>
      </div>

      <div className="flex flex-col gap-6 md:flex-row-reverse md:items-start">
      <aside className="md:w-64 md:shrink-0">
        <DashboardSideMenu
          locale={currentLocale}
          view={view}
          onSelect={setView}
          instagramConnected={instagramConnected}
          telegramStatus={telegramStatus}
        />
      </aside>
      <main className="min-w-0 flex-1">
      {view === 'instagram' && (
        <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={handleInstagramLogin}
              className={`border font-semibold py-2 px-4 rounded-lg transition shadow-none ${instagramConnected === true ? 'bg-green-600 border-green-600 text-white' : 'bg-transparent text-white border-white hover:bg-white hover:text-indigo-700'}`}
            >
              {instagramConnected === true ? t('dashboard.instagramConnected') : t('dashboard.connectInstagram')}
            </button>
            {isTestMode && instagramConnected === true && (
              <button
                type="button"
                onClick={handleSimulateWebhook}
                disabled={simulatingWebhook}
                className="border border-amber-300 font-semibold py-2 px-4 rounded-lg transition shadow-none text-amber-100 hover:bg-amber-100 hover:text-slate-900 disabled:opacity-60"
              >
                {simulatingWebhook ? t('dashboard.simulatingReviewDm') : t('dashboard.simulateReviewDm')}
              </button>
            )}
          </div>
        </div>
      )}
      {telegramMounted && (
        <div hidden={view !== 'telegram'}>
          {telegramStatus === 'loading' && (
            <p role="status" className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
              {t('dashboard.telegramStatus.loading')}
            </p>
          )}
          {telegramStatus === 'error' && (
            <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
              <p role="alert">{t('dashboard.telegramStatus.error')}</p>
              <button
                type="button"
                onClick={() => setTelegramStatusReload((n) => n + 1)}
                className="mt-3 border border-white font-semibold py-2 px-4 rounded-lg transition shadow-none text-white hover:bg-white hover:text-indigo-700"
              >
                {t('dashboard.telegramStatus.retry')}
              </button>
            </div>
          )}
          {(telegramStatus === 'connected' || telegramStatus === 'disconnected') && (
            <TelegramIntegrationPanel
              locale={currentLocale}
              userId={userId}
              telegramConnected={telegramStatus === 'connected'}
              onConnected={() => setTelegramStatus('connected')}
            />
          )}
        </div>
      )}
      {(view === 'live' || view === 'craft') && (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {view === 'craft' && (
        <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
          <div className="flex items-center justify-between mb-4 gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-2xl md:text-4xl bg-gradient-to-r from-[#f3aacb] via-[#a3bffa] to-[#e6ebfc] bg-clip-text text-transparent drop-shadow-lg tracking-tight" style={{
                fontFamily: '"Inter", sans-serif',
                fontWeight: '800',
                letterSpacing: '-0.04em',
                lineHeight: '1.2em',
                color: '#ffffff'
              }}>
                {t('dashboard.craftPersona')}
              </h2>
              {!(currentPersonaId && !areAllFieldsEmpty()) && (
                <>
                  <span className="text-sm md:text-base text-white/80">or use</span>
                  <button
                    className="bg-gradient-to-r from-blue-500 to-purple-600 text-white font-bold py-2 px-4 rounded-lg hover:from-blue-600 hover:to-purple-700 transition-all duration-300 shadow-md hover:shadow-lg disabled:opacity-60 disabled:cursor-not-allowed"
                    type="button"
                    onClick={() => setAiPersonaBuilderModalOpen(true)}
                    disabled={loadingAI || !canGenerateAITemplate()}
                  >
                    {loadingAI ? 'Generating...' : 'AI Persona Builder'}
                  </button>
                </>
              )}
            </div>
            {/* Show New Persona button only when an existing persona is displayed and not all fields are empty */}
            {currentPersonaId && !areAllFieldsEmpty() && (
              <button
                onClick={() => handlePersonaDropdownChange(NEW_PERSONA_OPTION_VALUE)}
                className="border border-white text-white font-semibold py-2 px-4 rounded-lg hover:bg-white hover:text-indigo-700 transition shadow-none bg-transparent"
              >
                {t('dashboard.newPersona')}
              </button>
            )}
          </div>
          
          {/* Form container */}
          <div className="space-y-6">
            {/* Basic Info */}
            <div className="mb-6">
              <label htmlFor="persona-name" className="block text-sm font-medium mb-1">
                {t('dashboard.a11y.personaNameLabel')}
              </label>
              <input
                id="persona-name"
                type="text"
                placeholder={t('dashboard.personality.placeholder.name')}
                className="w-full p-2 border rounded mb-2 text-blue-900 bg-blue-50"
                value={personality.name || ''}
                onChange={e => setPersonality(prev => ({ ...prev, name: e.target.value }))}
              />
              <label htmlFor="persona-description" className="block text-sm font-medium mb-1">
                {t('dashboard.a11y.personaDescriptionLabel')}
              </label>
              <textarea
                id="persona-description"
                placeholder={t('dashboard.personality.placeholder.description')}
                className="w-full p-2 border rounded h-20 text-blue-900 bg-blue-50"
                value={personality.description || ''}
                onChange={e => setPersonality(prev => ({ ...prev, description: e.target.value }))}
              />
            </div>

            {/* Childhood Experiences */}
            {Object.keys(personality.childhoodExperiences || {})
              .filter((section) => !(isTestMode && section === 'sexuality'))
              .map((section: string) => {
              
              const addItem = (newItem: string) => {
                if (newItem && newItem.trim()) {
                  setPersonality(prev => ({
                    ...prev,
                    childhoodExperiences: {
                      ...prev.childhoodExperiences,
                      [section]: [...(prev.childhoodExperiences[section as keyof typeof prev.childhoodExperiences] || []), newItem.trim()]
                    }
                  }));
                }
              };

              const removeItem = (index: number) => {
                setPersonality(prev => ({
                  ...prev,
                  childhoodExperiences: {
                    ...prev.childhoodExperiences,
                    [section]: (prev.childhoodExperiences[section as keyof typeof prev.childhoodExperiences] || []).filter((_, idx) => idx !== index)
                  }
                }));
              };



              return (
                <div key={section} className="mb-6">
                  <div className="flex items-center gap-2 mb-2">
                    <h3 className="font-medium capitalize">
                      {t(`dashboard.personality.${section}`)}
                    </h3>
                    <button
                      type="button"
                      aria-label={t('dashboard.a11y.addTo', { section: t(`dashboard.personality.${section}`) })}
                      onClick={() => {
                        openAddModal(
                          t(`dashboard.personality.${section}`),
                          t('dashboard.personality.addNew'),
                          (newItem: string) => {
                            if (newItem && newItem.trim()) {
                              addItem(newItem.trim());
                            }
                          }
                        );
                      }}
                      className="text-blue-500 hover:text-blue-700 text-lg font-bold w-6 h-6 flex items-center justify-center rounded-full hover:bg-blue-100 transition-colors"
                    >
                      +
                    </button>
                  </div>
                  
                  <ul className="mt-2 space-y-2">
                    {(personality.childhoodExperiences[section as keyof typeof personality.childhoodExperiences] || []).map((item, idx) => (
                      <li key={idx} className="bg-blue-100 text-blue-900 px-4 py-2 rounded shadow-sm flex items-center justify-between">
                        <span>{item}</span>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            aria-label={t('dashboard.a11y.removeItem', { item: item || '' })}
                            onClick={() => removeItem(idx)}
                            className="text-red-500 hover:text-red-700 text-2xl ml-2"
                          >
                            ×
                          </button>
                          <button
                            type="button"
                            aria-label={t('dashboard.a11y.editItem', { item: item || '' })}
                            onClick={() => {
                              setEditingValue({
                                section,
                                index: idx,
                                oldValue: item,
                                title: t(`dashboard.personality.${section}`),
                                placeholder: t('dashboard.personality.editValue')
                              });
                              setEditValueModalOpen(true);
                            }}
                            className="text-blue-500 hover:text-blue-700 text-sm px-2 py-1 rounded hover:bg-blue-500 hover:text-white transition-colors"
                            title={tCommon('edit')}
                          >
                            ✏️
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}

            {/* Character Traits */}
            <div className="mb-6">
              <div className="flex items-center gap-2 mb-2">
                <h3 className="font-medium">Character Traits</h3>
                <button
                  type="button"
                  aria-label={t('dashboard.a11y.addTo', { section: 'Character Traits' })}
                  onClick={() => {
                    openAddModal(
                      'Character Traits',
                      'Neuen Charakterzug hinzufügen',
                      (newTrait: string) => {
                        if (newTrait && newTrait.trim()) {
                          setPersonality(prev => ({
                            ...prev,
                            characterTraits: [...prev.characterTraits, newTrait.trim()]
                          }));
                        }
                      }
                    );
                  }}
                  className="text-blue-500 hover:text-blue-700 text-lg font-bold w-6 h-6 flex items-center justify-center rounded-full hover:bg-blue-100 transition-colors"
                >
                  +
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {(personality.characterTraits || []).map((trait: string, index: number) => (
                  <span
                    key={index}
                    className="bg-gray-100 text-blue-900 px-3 py-1 rounded-full flex items-center"
                  >
                    {trait}
                    <div className="flex gap-1 ml-2">
                      <button
                        type="button"
                        aria-label={t('dashboard.a11y.editItem', { item: trait || '' })}
                        onClick={() => {
                          setEditingValue({
                            section: 'characterTraits',
                            index,
                            oldValue: trait,
                            title: 'Character Traits',
                            placeholder: 'Edit character trait'
                          });
                          setEditValueModalOpen(true);
                        }}
                        className="text-blue-500 hover:text-blue-700 text-xs px-1 py-0.5 rounded hover:bg-blue-500 hover:text-white transition-colors"
                        title={tCommon('edit')}
                      >
                        ✏️
                      </button>
                      <button
                        type="button"
                        aria-label={t('dashboard.a11y.removeItem', { item: trait || '' })}
                        className="text-red-500 hover:text-red-700 text-2xl px-1 py-0.5 rounded hover:bg-red-500 hover:text-white transition-colors"
                        onClick={() => {
                          setPersonality(prev => ({
                            ...prev,
                            characterTraits: prev.characterTraits.filter((_, idx) => idx !== index)
                          }));
                        }}
                        title={tCommon('delete')}
                      >
                        ×
                      </button>
                    </div>
                  </span>
                ))}
              </div>
            </div>

            {/* Positive Traits */}
            <div className="mb-6">
              <h3 className="font-medium mb-2">Positive Traits</h3>
              <div className="space-y-3">
                <div>
                  <div className="flex items-center gap-2 mb-1">
                    <h4 className="text-sm font-medium text-gray-500">Personal & Intrinsic</h4>
                    <button
                      type="button"
                      aria-label={t('dashboard.a11y.addTo', { section: 'Personal & Intrinsic' })}
                      onClick={() => {
                        openAddModal(
                          'Personal & Intrinsic',
                          'Neuen persönlichen & intrinsischen Zug hinzufügen',
                          (newTrait: string) => {
                            if (newTrait && newTrait.trim()) {
                              setPersonality(prev => ({
                                ...prev,
                                positiveTraits: {
                                  ...prev.positiveTraits,
                                  personalIntrinsic: [...prev.positiveTraits.personalIntrinsic, newTrait.trim()]
                                }
                              }));
                            }
                          }
                        );
                      }}
                      className="text-green-500 hover:text-green-700 text-sm font-bold w-5 h-5 flex items-center justify-center rounded-full hover:bg-green-100 transition-colors"
                    >
                      +
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(personality.positiveTraits?.personalIntrinsic || []).map((trait: string, index: number) => (
                      <span key={index} className="bg-green-100 text-green-900 px-3 py-1 rounded-full text-sm flex items-center">
                        {trait}
                        <div className="flex gap-1 ml-2">
                          <button
                            type="button"
                            aria-label={t('dashboard.a11y.editItem', { item: trait || '' })}
                            onClick={() => {
                              setEditingValue({
                                section: 'personalIntrinsic',
                                index,
                                oldValue: trait,
                                title: 'Personal & Intrinsic',
                                placeholder: 'Edit trait'
                              });
                              setEditValueModalOpen(true);
                            }}
                            className="text-blue-500 hover:text-blue-700 text-xs px-1 py-0.5 rounded hover:bg-blue-500 hover:text-white transition-colors"
                            title={tCommon('edit')}
                          >
                            ✏️
                          </button>
                          <button
                            type="button"
                            aria-label={t('dashboard.a11y.removeItem', { item: trait || '' })}
                            onClick={() => {
                              setPersonality(prev => ({
                                ...prev,
                                positiveTraits: {
                                  ...prev.positiveTraits,
                                  personalIntrinsic: prev.positiveTraits.personalIntrinsic.filter((_, idx) => idx !== index)
                                }
                              }));
                            }}
                            className="text-red-500 hover:text-red-700 text-2xl px-1 py-0.5 rounded hover:bg-red-500 hover:text-white transition-colors"
                            title={tCommon('delete')}
                          >
                            ×
                          </button>
                        </div>
                      </span>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="flex items-center gap-2 mb-1">
                    <h4 className="text-sm font-medium text-gray-500">Social & Communicative</h4>
                    <button
                      type="button"
                      aria-label={t('dashboard.a11y.addTo', { section: 'Social & Communicative' })}
                      onClick={() => {
                        openAddModal(
                          'Social & Communicative',
                          'Neuen sozialen & kommunikativen Zug hinzufügen',
                          (newTrait: string) => {
                            if (newTrait && newTrait.trim()) {
                              setPersonality(prev => ({
                                ...prev,
                                positiveTraits: {
                                  ...prev.positiveTraits,
                                  socialCommunicative: [...prev.positiveTraits.socialCommunicative, newTrait.trim()]
                                }
                              }));
                            }
                          }
                        );
                      }}
                      className="text-blue-500 hover:text-blue-700 text-sm font-bold w-5 h-5 flex items-center justify-center rounded-full hover:bg-blue-100 transition-colors"
                    >
                      +
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(personality.positiveTraits?.socialCommunicative || []).map((trait: string, index: number) => (
                      <span key={index} className="bg-blue-100 text-blue-900 px-3 py-1 rounded-full text-sm flex items-center">
                        {trait}
                        <button
                          type="button"
                          aria-label={t('dashboard.a11y.removeItem', { item: trait || '' })}
                          onClick={() => {
                            setPersonality(prev => ({
                              ...prev,
                              positiveTraits: {
                                ...prev.positiveTraits,
                                socialCommunicative: prev.positiveTraits.socialCommunicative.filter((_, idx) => idx !== index)
                              }
                            }));
                          }}
                          className="ml-2 text-red-500 hover:text-red-700 text-xs"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="flex items-center gap-2 mb-1">
                    <h4 className="text-sm font-medium text-gray-500">{t('dashboard.personality.professionalCognitive')}</h4>
                    <button
                      type="button"
                      aria-label={t('dashboard.a11y.addTo', { section: t('dashboard.personality.professionalCognitive') })}
                      onClick={() => {
                        openAddModal(
                          t('dashboard.personality.professionalCognitive'),
                          t('dashboard.personality.addNewTrait'),
                          (newTrait: string) => {
                            if (newTrait && newTrait.trim()) {
                              setPersonality(prev => ({
                                ...prev,
                                positiveTraits: {
                                  ...prev.positiveTraits,
                                  professionalCognitive: [...prev.positiveTraits.professionalCognitive, newTrait.trim()]
                                }
                              }));
                            }
                          }
                        );
                      }}
                      className="text-purple-500 hover:text-purple-700 text-sm font-bold w-5 h-5 flex items-center justify-center rounded-full hover:bg-purple-100 transition-colors"
                    >
                      +
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(personality.positiveTraits?.professionalCognitive || []).map((trait: string, index: number) => (
                      <span key={index} className="bg-purple-100 text-purple-900 px-3 py-1 rounded-full text-sm flex items-center">
                        {trait}
                        <button
                          type="button"
                          aria-label={t('dashboard.a11y.removeItem', { item: trait || '' })}
                          onClick={() => {
                            setPersonality(prev => ({
                              ...prev,
                              positiveTraits: {
                                ...prev.positiveTraits,
                                professionalCognitive: prev.positiveTraits.professionalCognitive.filter((_, idx) => idx !== index)
                              }
                            }));
                          }}
                          className="ml-2 text-red-500 hover:text-red-700 text-xs"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* Negative Traits */}
            <div className="mb-6">
              <div className="flex items-center gap-2 mb-2">
                <h3 className="font-medium">{t('dashboard.personality.negativeTraits')}</h3>
                <button
                  type="button"
                  aria-label={t('dashboard.a11y.addTo', { section: t('dashboard.personality.negativeTraits') })}
                  onClick={() => {
                    openAddModal(
                      t('dashboard.personality.negativeTraits'),
                      t('dashboard.personality.addNewTrait'),
                      (newTrait: string) => {
                        if (newTrait && newTrait.trim()) {
                          setPersonality(prev => ({
                            ...prev,
                            negativeTraits: [...prev.negativeTraits, newTrait.trim()]
                          }));
                        }
                      }
                    );
                  }}
                  className="text-red-500 hover:text-red-700 text-lg font-bold w-6 h-6 flex items-center justify-center rounded-full hover:bg-red-100 transition-colors"
                >
                  +
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {(personality.negativeTraits || []).map((trait: string, index: number) => (
                  <span key={index} className="bg-red-100 text-red-900 px-3 py-1 rounded-full text-sm flex items-center">
                    {trait}
                    <div className="flex gap-1 ml-2">
                      <button
                        type="button"
                        aria-label={t('dashboard.a11y.editItem', { item: trait || '' })}
                        onClick={() => {
                          setEditingValue({
                            section: 'negativeTraits',
                            index,
                            oldValue: trait,
                            title: t('dashboard.personality.negativeTraits'),
                            placeholder: 'Edit trait'
                          });
                          setEditValueModalOpen(true);
                        }}
                        className="text-blue-500 hover:text-blue-700 text-xs px-1 py-0.5 rounded hover:bg-blue-500 hover:text-white transition-colors"
                        title={tCommon('edit')}
                      >
                        ✏️
                      </button>
                      <button
                        type="button"
                        aria-label={t('dashboard.a11y.removeItem', { item: trait || '' })}
                        onClick={() => {
                          setPersonality(prev => ({
                            ...prev,
                            negativeTraits: prev.negativeTraits.filter((_, idx) => idx !== index)
                          }));
                        }}
                        className="text-red-500 hover:text-red-700 text-2xl px-1 py-0.5 rounded hover:bg-red-500 hover:text-white transition-colors"
                        title={tCommon('delete')}
                      >
                        ×
                      </button>
                    </div>
                  </span>
                ))}
              </div>
            </div>

            {/* Areas of Interest */}
            <div className="mb-6">
              <div className="flex items-center gap-2 mb-2">
                <h3 className="font-medium">{t('dashboard.personality.areasOfInterest')}</h3>
                <button
                  type="button"
                  aria-label={t('dashboard.a11y.addTo', { section: t('dashboard.personality.areasOfInterest') })}
                  onClick={() => {
                    openAddModal(
                      t('dashboard.personality.areasOfInterest'),
                      t('dashboard.personality.addNewInterest'),
                      (newInterest: string) => {
                        if (newInterest && newInterest.trim()) {
                          setPersonality(prev => ({
                            ...prev,
                            areasOfInterest: [...prev.areasOfInterest, newInterest.trim()]
                          }));
                        }
                      }
                    );
                  }}
                  className="text-yellow-500 hover:text-yellow-700 text-lg font-bold w-6 h-6 flex items-center justify-center rounded-full hover:bg-yellow-100 transition-colors"
                >
                  +
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {(personality.areasOfInterest || []).map((interest: string, index: number) => (
                  <span key={index} className="bg-yellow-100 text-yellow-900 px-3 py-1 rounded-full text-sm flex items-center">
                    {interest}
                    <div className="flex gap-1 ml-2">
                      <button
                        type="button"
                        aria-label={t('dashboard.a11y.editItem', { item: interest || '' })}
                        onClick={() => {
                          setEditingValue({
                            section: 'areasOfInterest',
                            index,
                            oldValue: interest,
                            title: t('dashboard.personality.areasOfInterest'),
                            placeholder: 'Edit interest'
                          });
                          setEditValueModalOpen(true);
                        }}
                        className="text-blue-500 hover:text-blue-700 text-xs px-1 py-0.5 rounded hover:bg-blue-500 hover:text-white transition-colors"
                        title={tCommon('edit')}
                      >
                        ✏️
                      </button>
                      <button
                        type="button"
                        aria-label={t('dashboard.a11y.removeItem', { item: interest || '' })}
                        onClick={() => {
                          setPersonality(prev => ({
                            ...prev,
                            areasOfInterest: prev.areasOfInterest.filter((_, idx) => idx !== index)
                          }));
                        }}
                        className="text-red-500 hover:text-red-700 text-2xl px-1 py-0.5 rounded hover:bg-red-500 hover:text-white transition-colors"
                        title={tCommon('delete')}
                      >
                        ×
                      </button>
                    </div>
                  </span>
                ))}
              </div>
            </div>

            {/* Emotional Triggers */}
            <div className="mb-6">
              <div className="flex items-center gap-2 mb-2">
                <h3 className="font-medium">{t('dashboard.personality.emotionalTriggers')}</h3>
                <button
                  type="button"
                  aria-label={t('dashboard.a11y.addTo', { section: t('dashboard.personality.emotionalTriggers') })}
                  onClick={() => {
                    openAddModal(
                      t('dashboard.personality.emotionalTriggers'),
                      t('dashboard.personality.addNewTrigger'),
                      (newTrigger: string) => {
                        if (newTrigger && newTrigger.trim()) {
                          setPersonality(prev => ({
                            ...prev,
                            emotionalTriggers: [...prev.emotionalTriggers, newTrigger.trim()]
                          }));
                        }
                      }
                    );
                  }}
                  className="text-orange-500 hover:text-orange-700 text-lg font-bold w-6 h-6 flex items-center justify-center rounded-full hover:bg-orange-100 transition-colors"
                >
                  +
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {(personality.emotionalTriggers || []).map((trigger: string, index: number) => (
                  <div key={index} className="bg-orange-100 text-orange-900 px-3 py-1 rounded-full text-sm flex items-center gap-2">
                    <span>{trigger}</span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        aria-label={t('dashboard.a11y.editItem', { item: trigger || '' })}
                        onClick={() => {
                          setEditingValue({
                            section: 'emotionalTriggers',
                            index,
                            oldValue: trigger,
                            title: t('dashboard.personality.emotionalTriggers'),
                            placeholder: 'Edit trigger'
                          });
                          setEditValueModalOpen(true);
                        }}
                        className="text-blue-500 text-xs px-1 py-0.5 rounded"
                        title={tCommon('edit')}
                      >
                        ✏️
                      </button>
                      <button
                        type="button"
                        aria-label={t('dashboard.a11y.removeItem', { item: trigger || '' })}
                        onClick={() => {
                          setPersonality(prev => ({
                            ...prev,
                            emotionalTriggers: prev.emotionalTriggers.filter((_, idx) => idx !== index)
                          }));
                        }}
                        className="text-red-500 text-2xl px-1 py-0.5 rounded"
                        title={tCommon('delete')}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Communication Style */}
            <div className="mb-6">
              <h3 className="font-medium mb-2">Communication Style</h3>
              <div className="space-y-3">
                <div>
                  <label className="block text-sm font-medium text-gray-600 mb-1">Tone</label>
                  <input
                    type="text"
                    className="w-full p-2 border rounded text-blue-900 bg-blue-50"
                    value={personality.communicationStyle?.tone || ''}
                    onChange={e => setPersonality(prev => ({ 
                      ...prev, 
                      communicationStyle: { ...prev.communicationStyle, tone: e.target.value }
                    }))}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-600 mb-1">Word Choice</label>
                  <input
                    type="text"
                    className="w-full p-2 border rounded text-blue-900 bg-blue-50"
                    value={personality.communicationStyle?.wordChoice || ''}
                    onChange={e => setPersonality(prev => ({ 
                      ...prev, 
                      communicationStyle: { ...prev.communicationStyle, wordChoice: e.target.value }
                    }))}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-600 mb-1">Response Patterns</label>
                  <input
                    type="text"
                    className="w-full p-2 border rounded text-blue-900 bg-blue-50"
                    value={personality.communicationStyle?.responsePatterns || ''}
                    onChange={e => setPersonality(prev => ({ 
                      ...prev, 
                      communicationStyle: { ...prev.communicationStyle, responsePatterns: e.target.value }
                    }))}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-600 mb-1">Humor</label>
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={personality.communicationStyle?.humor?.humorEnabled || false}
                        onChange={e => setPersonality(prev => ({ 
                          ...prev, 
                          communicationStyle: { 
                            ...prev.communicationStyle, 
                            humor: { ...prev.communicationStyle.humor, humorEnabled: e.target.checked }
                          }
                        }))}
                        className="accent-blue-500"
                      />
                      <span className="text-sm">Humor Enabled</span>
                    </div>
                    <div>
                      <div className="flex items-center gap-2 mb-1">
                        <label className="block text-xs text-gray-500">Humor Types</label>
                        <button
                          type="button"
                          aria-label={t('dashboard.a11y.addTo', { section: 'Humor Types' })}
                          onClick={() => {
                            openAddModal(
                              'Humor Types',
                              t('dashboard.personality.addNewHumorType'),
                              (newType: string) => {
                                if (newType && newType.trim()) {
                                  setPersonality(prev => ({
                                    ...prev,
                                    communicationStyle: {
                                      ...prev.communicationStyle,
                                      humor: {
                                        ...prev.communicationStyle.humor,
                                        humorTypes: [...prev.communicationStyle.humor.humorTypes, newType.trim()]
                                      }
                                    }
                                  }));
                                }
                              }
                            );
                          }}
                          className="text-pink-500 hover:text-pink-700 text-xs font-bold w-4 h-4 flex items-center justify-center rounded-full hover:bg-pink-100 transition-colors"
                        >
                          +
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {(personality.communicationStyle?.humor?.humorTypes || []).map((type: string, index: number) => (
                          <span key={index} className="bg-pink-100 text-pink-900 px-2 py-1 rounded text-xs flex items-center">
                            {type}
                            <button
                              type="button"
                              aria-label={t('dashboard.a11y.removeItem', { item: type || '' })}
                              onClick={() => {
                                setPersonality(prev => ({
                                  ...prev,
                                  communicationStyle: {
                                    ...prev.communicationStyle,
                                    humor: {
                                      ...prev.communicationStyle.humor,
                                      humorTypes: prev.communicationStyle.humor.humorTypes.filter((_, idx) => idx !== index)
                                    }
                                  }
                                }));
                              }}
                              className="ml-1 text-red-500 hover:text-red-700 text-xs"
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs text-gray-500 mb-1">Humor Intensity</label>
                      <input
                        type="text"
                        className="w-full p-2 border rounded text-blue-900 bg-blue-50 text-sm"
                        value={personality.communicationStyle?.humor?.humorIntensity || ''}
                        onChange={e => setPersonality(prev => ({ 
                          ...prev, 
                          communicationStyle: { 
                            ...prev.communicationStyle, 
                            humor: { ...prev.communicationStyle.humor, humorIntensity: e.target.value }
                          }
                        }))}
                      />
                    </div>
                    <div>
                      <div className="flex items-center gap-2 mb-1">
                        <label className="block text-xs text-gray-500">Humor Exclusion Topics</label>
                        <button
                          type="button"
                          aria-label={t('dashboard.a11y.addTo', { section: 'Humor Exclusion Topics' })}
                          onClick={() => {
                            openAddModal(
                              'Humor Exclusion Topics',
                              t('dashboard.personality.addNewExclusionTopic'),
                              (newTopic: string) => {
                                if (newTopic && newTopic.trim()) {
                                  setPersonality(prev => ({
                                    ...prev,
                                    communicationStyle: {
                                      ...prev.communicationStyle,
                                      humor: {
                                        ...prev.communicationStyle.humor,
                                        humorExclusionTopics: [...prev.communicationStyle.humor.humorExclusionTopics, newTopic.trim()]
                                      }
                                    }
                                  }));
                                }
                              }
                            );
                          }}
                          className="text-gray-500 hover:text-gray-700 text-xs font-bold w-4 h-4 flex items-center justify-center rounded-full hover:bg-gray-100 transition-colors"
                        >
                          +
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {(personality.communicationStyle?.humor?.humorExclusionTopics || []).map((topic: string, index: number) => (
                          <span key={index} className="bg-gray-100 text-gray-900 px-2 py-1 rounded text-xs flex items-center">
                            {topic}
                            <button
                              type="button"
                              aria-label={t('dashboard.a11y.removeItem', { item: topic || '' })}
                              onClick={() => {
                                setPersonality(prev => ({
                                  ...prev,
                                  communicationStyle: {
                                    ...prev.communicationStyle,
                                    humor: {
                                      ...prev.communicationStyle.humor,
                                      humorExclusionTopics: prev.communicationStyle.humor.humorExclusionTopics.filter((_, idx) => idx !== index)
                                    }
                                  }
                                }));
                              }}
                              className="ml-1 text-red-500 hover:text-red-700 text-xs"
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Add more sections for other persona components */}
            <div className="flex justify-between items-end mt-6">
              {/* Debug Buttons Row - Left Side, Stacked Vertically */}
              {process.env.NODE_ENV !== 'production' && (
                <div className="flex flex-col gap-2 mb-3">
                  <button
                    className="border border-gray-400 text-gray-400 text-xs font-medium py-1 px-3 rounded-md hover:bg-gray-400 hover:text-gray-800 transition-all duration-200 bg-transparent"
                    type="button"
                    onClick={handleFillWithTemplate}
                  >
                    Fill with template.json
                  </button>
                  {!window.location.href.includes('rudolpho') && (
                    <button
                      className="border border-green-400 text-green-400 text-xs font-medium py-1 px-3 rounded-md hover:bg-green-400 hover:text-gray-800 transition-all duration-200 bg-transparent disabled:opacity-60"
                      type="button"
                      onClick={handleSaveAsTemplate}
                      disabled={!personality.name.trim()}
                    >
                      Save as Template
                    </button>
                  )}
                </div>
              )}

              {/* Production Buttons Row - Right Side, New Order */}
              <div className="flex gap-2 mb-3 ml-auto">
                <button 
                  className={`bg-gradient-to-r from-red-500 to-pink-600 text-white font-bold py-3 px-6 rounded-xl hover:from-red-600 hover:to-pink-700 transition-all duration-300 shadow-lg hover:shadow-xl transform hover:scale-105 ${
                    !selectedPersonaId ? 'opacity-50 cursor-not-allowed transform-none shadow-none' : ''
                  }`} 
                  onClick={handleDeletePersona}
                  disabled={!selectedPersonaId}
                >
                  {tCommon('delete')}
                </button>
                <button 
                  className="bg-gradient-to-r from-yellow-500 to-orange-500 text-white font-bold py-3 px-6 rounded-xl hover:from-yellow-600 hover:to-orange-600 transition-all duration-300 shadow-lg hover:shadow-xl transform hover:scale-105"
                  onClick={() => {
                    // Keep the current persona name and description, only clear the values
                    const currentName = personality.name;
                    const currentDescription = personality.description;
                    setPersonality({
                      name: currentName,
                      description: currentDescription,
                      systemPrompt: '',
                      skills: personality.skills,
                      childhoodExperiences: {
                        personalDevelopment: [],
                        sexuality: [],
                        generalExperiences: [],
                        socialEnvironmentFriendships: [],
                        educationLearning: [],
                        familyRelationships: []
                      },
                      emotionalTriggers: [],
                      characterTraits: [],
                      positiveTraits: {
                        socialCommunicative: [],
                        professionalCognitive: [],
                        personalIntrinsic: []
                      },
                      negativeTraits: [],
                      areasOfInterest: [],
                      communicationStyle: {
                        tone: '',
                        wordChoice: '',
                        responsePatterns: '',
                        humor: {
                          humorEnabled: false,
                          humorTypes: [],
                          humorIntensity: '',
                          humorExclusionTopics: []
                        }
                      }
                    });
                    // Don't clear currentPersonaId and selectedPersonaId to keep the persona context
                  }}
                >
                  Clear
                </button>
                <button
                  className="bg-gradient-to-r from-green-500 to-emerald-600 text-white font-bold py-3 px-6 rounded-xl hover:from-green-600 hover:to-emerald-700 transition-all duration-300 shadow-lg hover:shadow-xl transform hover:scale-105"
                  onClick={handleSavePersona}
                  disabled={saving}
                >
                  {saving ? tCommon('loading') : tCommon('save')}
                </button>
              </div>
              {(() => {
                const saved = currentPersonaId ? personas.find(p => String(p.id) === String(currentPersonaId)) : undefined;
                if (!saved || saved.active) return null;
                return (
                  <div className="mt-4 flex flex-col gap-2 rounded-lg border border-yellow-400/40 bg-yellow-500/10 p-3 text-sm text-yellow-100 md:flex-row md:items-center md:justify-between" role="status">
                    <span>{t('dashboard.personaNotLiveYet', { name: saved.name })}</span>
                    <button
                      type="button"
                      onClick={() => handleActivatePersona(saved.id)}
                      className="rounded-lg bg-green-600 px-4 py-2 font-semibold text-white hover:bg-green-700"
                    >
                      {t('dashboard.activateNow')}
                    </button>
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
        )}

        <div className={`space-y-6 ${view === 'live' ? 'lg:col-span-2' : ''}`}>
          {view === 'live' && (
          <>
          {/* Deine Personas Section as Card */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white mb-8">
            <h2 className="text-2xl md:text-4xl mb-4 bg-gradient-to-r from-[#f3aacb] via-[#a3bffa] to-[#e6ebfc] bg-clip-text text-transparent drop-shadow-lg tracking-tight" style={{
              fontFamily: '"Inter", sans-serif',
              fontWeight: '800',
              letterSpacing: '-0.04em',
              lineHeight: '1.2em',
              color: '#ffffff'
            }}>
              {t('dashboard.yourPersonas')}
            </h2>
            {Array.isArray(personas) && personas.length > 0 ? (
              <div className="space-y-2">
                {/* Live Chatbot Indicator */}
                {(() => {
                  const activePersona = personas.find(p => p.active);
                  if (activePersona) {
                    return (
                      <div className="flex flex-col md:flex-row md:items-center md:gap-4 gap-2">
                        <span 
                          className="text-sm font-medium text-green-500"
                          style={{
                            fontFamily: '"Inter", sans-serif',
                            fontWeight: '600'
                          }}
                        >
                          {t('dashboard.liveChatbot')}:
                        </span>
                        <div className="flex items-center gap-3">
                          <span className="text-sm text-white font-medium">
                            {activePersona.name}
                          </span>
                          <span className="text-xs text-gray-300">
                            {personaMessageCountLoading
                              ? t('dashboard.loading') || 'Loading...'
                              : `Messages received: ${personaMessageCount ?? 0}`}
                          </span>
                        </div>
                      </div>
                    );
                  }
                  return null;
                })()}
                
                <div className="flex flex-wrap items-start gap-4">
                <label htmlFor="persona-select" className="sr-only">{t('dashboard.a11y.selectPersona')}</label>
                <select
                  id="persona-select"
                  className="p-2 border rounded text-black min-w-[220px]" // wider dropdown
                  value={selectedPersonaId || NEW_PERSONA_OPTION_VALUE}
                  onChange={e => handlePersonaDropdownChange(e.target.value)}
                >
                  <option value={NEW_PERSONA_OPTION_VALUE}>{String(t('dashboard.newPersona'))}</option>
                  {personas.filter(persona => persona && persona.id && persona.name).map((persona) => (
                    <option key={persona.id} value={persona.id}>
                      {persona.name} {persona.active ? ' (Live)' : ''}
                    </option>
                  ))}
                </select>
                
                {/* Active Switch */}
                {selectedPersonaId && (() => {
                  const selected = personas.find(p => p.id === selectedPersonaId || p.id === String(selectedPersonaId) || String(p.id) === selectedPersonaId);
                  
                  if (selected) {
                    const transparencyOn = selected.transparencyMode ?? true;
                    return (
                      <div className="flex flex-wrap items-start gap-4">
                        <div className="flex min-h-10 items-center gap-2">
                          <span
                            id="persona-active-label"
                            className="text-sm font-medium text-gray-400"
                            style={{
                              fontFamily: '"Inter", sans-serif',
                              fontWeight: '500'
                            }}
                          >
                            {t('dashboard.a11y.activeLabel')}
                          </span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={Boolean(selected.active)}
                            aria-label={t('dashboard.a11y.activatePersona', { name: selected.name })}
                            onClick={() => handleActivatePersona(selected.id)}
                            className={`relative inline-flex h-6 w-12 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#f3aacb] border border-gray-300
                              ${selected.active ? 'bg-green-500' : 'bg-gray-300'}`}
                          >
                            <span
                              className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200
                                ${selected.active ? 'translate-x-6' : 'translate-x-1'}`}
                            />
                          </button>
                        </div>
                        {/* AI transparency switch; keyed so its note closes when another persona is selected. */}
                        <AiTransparencySwitch
                          key={selected.id}
                          on={transparencyOn}
                          saving={transparencySaving}
                          onToggle={() => handleToggleTransparency(selected.id)}
                          label={t('dashboard.aiTransparencyLabel')}
                          tooltip={t('dashboard.aiTransparencyTooltip')}
                          offHint={t('dashboard.aiTransparencyOffHint')}
                          infoButtonLabel={t('dashboard.aiTransparencyInfoButton')}
                        />
                        {/* Review #22: announce live-state changes to screen readers. */}
                        <span className="sr-only" role="status" aria-live="polite">
                          {selected.active
                            ? t('dashboard.a11y.personaIsLive', { name: selected.name })
                            : t('dashboard.a11y.personaIsNotLive', { name: selected.name })}
                        </span>
                      </div>
                    );
                  }
                  return null;
                })()}
                </div>
                {/* Review #20: new personas start inactive; make the activation step explicit. */}
                {!personas.some(p => p.active) && (
                  <div className="mt-3 rounded-lg border border-yellow-400/40 bg-yellow-500/10 p-3 text-sm text-yellow-100">
                    {t('dashboard.noLivePersonaHint')}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-start gap-3">
                <span className="text-gray-400">{t('dashboard.noPersonasYet')}</span>
                <button
                  type="button"
                  onClick={() => {
                    setView('craft');
                    handlePersonaDropdownChange(NEW_PERSONA_OPTION_VALUE);
                  }}
                  className="bg-gradient-to-r from-green-500 to-emerald-600 text-white font-bold py-2 px-4 rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all"
                >
                  {t('dashboard.createPersonaCta')}
                </button>
              </div>
            )}
          </div>
          </>
          )}

          {view === 'craft' && (
          <>
          {/* System Prompt Section as Card */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            <h2 className="text-2xl md:text-4xl mb-4 bg-gradient-to-r from-[#f3aacb] via-[#a3bffa] to-[#e6ebfc] bg-clip-text text-transparent drop-shadow-lg tracking-tight" style={{
              fontFamily: '"Inter", sans-serif',
              fontWeight: '800',
              letterSpacing: '-0.04em',
              lineHeight: '1.2em',
              color: '#ffffff'
            }}>
              <label htmlFor="persona-system-prompt">{t('dashboard.systemPrompt.title')}</label>
            </h2>
            <p className="text-sm mb-4 opacity-80">
              {t('dashboard.systemPrompt.subtitle')}
            </p>
            <textarea
              id="persona-system-prompt"
              placeholder={t('dashboard.systemPrompt.placeholder')}
              className="w-full p-3 border rounded text-blue-900 bg-blue-50 min-h-[120px] resize-y"
              value={personality.systemPrompt || ''}
              onChange={e => setPersonality(prev => ({ ...prev, systemPrompt: e.target.value }))}
            />
          </div>

          {/* Skills Section as Card */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            {!isProUser && (
              <button
                type="button"
                onClick={handleUpgrade}
                className="mb-3 rounded-full border border-yellow-400/60 bg-yellow-500/10 px-3 py-1 text-xs font-semibold text-yellow-100 hover:bg-yellow-500/20"
              >
                {t('dashboard.skills.paidOnly')}
              </button>
            )}
            <div className={isProUser ? '' : 'opacity-50'}>
              <h2 className="text-2xl md:text-4xl mb-4 bg-gradient-to-r from-[#f3aacb] via-[#a3bffa] to-[#e6ebfc] bg-clip-text text-transparent drop-shadow-lg tracking-tight" style={{
                fontFamily: '"Inter", sans-serif',
                fontWeight: '800',
                letterSpacing: '-0.04em',
                lineHeight: '1.2em',
                color: '#ffffff'
              }}>
                {t('dashboard.skills.title')}
              </h2>
              <p className="text-sm mb-4 opacity-80">
                {t('dashboard.skills.subtitle')}
              </p>
              <fieldset disabled={!isProUser} className="space-y-3">
                {PERSONA_SKILL_KEYS.map((key) => (
                  <label
                    key={key}
                    className={`flex items-start gap-3 ${isProUser ? 'cursor-pointer' : 'cursor-not-allowed'}`}
                  >
                    <input
                      type="checkbox"
                      className="mt-1 h-4 w-4 accent-blue-500"
                      checked={isProUser && normalizePersonaSkills(personality.skills)[key]}
                      onChange={(e) =>
                        setPersonality((prev) => ({
                          ...prev,
                          skills: { ...normalizePersonaSkills(prev.skills), [key]: e.target.checked },
                        }))
                      }
                    />
                    <span>
                      <span className="block font-semibold">{t(`dashboard.skills.${key}.name`)}</span>
                      <span className="block text-sm opacity-80">{t(`dashboard.skills.${key}.description`)}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            </div>
          </div>
          </>
          )}

          {view === 'live' && (
          <>
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            <div className="flex items-center gap-4 mb-4">
              <h2 className="text-2xl md:text-4xl bg-gradient-to-r from-[#f3aacb] via-[#a3bffa] to-[#e6ebfc] bg-clip-text text-transparent drop-shadow-lg tracking-tight m-0" style={{
                fontFamily: '"Inter", sans-serif',
                fontWeight: '800',
                letterSpacing: '-0.04em',
                lineHeight: '1.2em',
                color: '#ffffff'
              }}>
                {t('dashboard.dmSettings.title')}
              </h2>
              <div className="flex-grow" />
              <span className="font-semibold text-sm md:text-base">{t('dashboard.autorespondingToDMs')}</span>
              <button
                id="dm-active"
                type="button"
                role="switch"
                aria-checked={dmSettings.active}
                aria-busy={autorespondSaving}
                disabled={!autorespondLoaded || autorespondSaving}
                onClick={handleToggleDmAutorespond}
                className={`relative inline-flex h-6 w-12 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#f3aacb] border border-gray-300 disabled:opacity-60 disabled:cursor-wait
                  ${dmSettings.active ? 'bg-green-500' : 'bg-gray-300'}`}
              >
                <span
                  className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200
                    ${dmSettings.active ? 'translate-x-6' : 'translate-x-1'}`}
                />
              </button>
            </div>
            {autorespondStatus && (
              <p
                role="status"
                className={`-mt-2 mb-4 text-right text-sm ${autorespondStatus.kind === 'error' ? 'text-red-400' : 'text-green-400'}`}
              >
                {autorespondStatus.text}
              </p>
            )}
            <div className="space-y-4">
              {/* Delay of answers caption and duration fields */}
              <div className="mb-2">
                <span className="block font-semibold mb-1">{t('dashboard.delayOfResponse')}</span>
                <div className="flex gap-4 items-center">
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min="0"
                      max="1000"
                      placeholder="5"
                      className="w-16 p-1 border rounded text-black text-sm"
                      value={personality.delayMin || ''}
                      onChange={(e) => {
                        const value = parseInt(e.target.value) || 0;
                        setPersonality(prev => ({
                          ...prev,
                          delayMin: value
                        }));
                      }}
                      onBlur={() => {
                        // Validate and save on blur
                        const min = personality.delayMin || 0;
                        const max = personality.delayMax || 10;
                        if (min >= 0 && min <= 1000 && max >= 0 && max <= 1000 && min <= max) {
                          handleSavePersona();
                        }
                      }}
                    />
                    <span className="text-sm text-white">-</span>
                    <input
                      type="number"
                      min="0"
                      max="1000"
                      placeholder="10"
                      className="w-16 p-1 border rounded text-black text-sm"
                      value={personality.delayMax || ''}
                      onChange={(e) => {
                        const value = parseInt(e.target.value) || 0;
                        setPersonality(prev => ({
                          ...prev,
                          delayMax: value
                        }));
                      }}
                      onBlur={() => {
                        // Validate and save on blur
                        const min = personality.delayMin || 0;
                        const max = personality.delayMax || 10;
                        if (min >= 0 && min <= 1000 && max >= 0 && max <= 1000 && min <= max) {
                          handleSavePersona();
                        }
                      }}
                    />
                    <span className="text-sm text-white">minutes</span>
                  </div>
                </div>
                {(personality.delayMin !== undefined || personality.delayMax !== undefined) && (
                  <div className="mt-1">
                    {(() => {
                      const min = personality.delayMin || 0;
                      const max = personality.delayMax || 10;
                      if (min < 0 || min > 1000 || max < 0 || max > 1000) {
                        return <span className="text-red-400 text-xs">Values must be between 0-1000</span>;
                      } else if (min > max) {
                        return <span className="text-red-400 text-xs">Minimum must be less than or equal to maximum</span>;
                      }
                      return null;
                    })()}
                  </div>
                )}
              </div>
              
              {/* Remove the Product Links section from here - it will be moved to its own card */}
            </div>
          </div>
          </>
          )}

          {view === 'live' && (
          <>
          {/* Comment Settings (similar structure) */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            <div className="flex items-center gap-4 mb-4">
              <h2 className="text-2xl md:text-4xl bg-gradient-to-r from-[#f3aacb] via-[#a3bffa] to-[#e6ebfc] bg-clip-text text-transparent drop-shadow-lg tracking-tight m-0" style={{
                fontFamily: '"Inter", sans-serif',
                fontWeight: '800',
                letterSpacing: '-0.04em',
                lineHeight: '1.2em',
                color: '#ffffff'
              }}>
                {t('dashboard.commentSettings.title')}
              </h2>
              <div className="flex-grow" />
              <span className="font-semibold text-sm md:text-base">{t('dashboard.autorespondingToComments')}</span>
              <button
                id="comment-active"
                type="button"
                role="switch"
                aria-checked={false}
                aria-disabled
                disabled
                title={t('dashboard.commentsAutorespondUnavailable')}
                className="relative inline-flex h-6 w-12 items-center rounded-full border border-gray-300 bg-gray-300 opacity-50 cursor-not-allowed"
              >
                <span className="inline-block h-5 w-5 translate-x-1 transform rounded-full bg-white shadow" />
              </button>
            </div>
            <p className="-mt-2 mb-4 text-right text-sm text-gray-400">{t('dashboard.commentsAutorespondUnavailable')}</p>
            {/* Delay of answers caption and duration fields for comments */}
            <div className="mb-2">
              <span className="block font-semibold mb-1">{t('dashboard.delayOfResponse')}</span>
              <div className="flex gap-4 items-center">
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min="0"
                    max="1000"
                    placeholder="5"
                    className="w-16 p-1 border rounded text-black text-sm"
                    value={personality.delayMin || ''}
                    onChange={(e) => {
                      const value = parseInt(e.target.value) || 0;
                      setPersonality(prev => ({
                        ...prev,
                        delayMin: value
                      }));
                    }}
                    onBlur={() => {
                      // Validate and save on blur
                      const min = personality.delayMin || 0;
                      const max = personality.delayMax || 10;
                      if (min >= 0 && min <= 1000 && max >= 0 && max <= 1000 && min <= max) {
                        handleSavePersona();
                      }
                    }}
                  />
                  <span className="text-sm text-white">-</span>
                  <input
                    type="number"
                    min="0"
                    max="1000"
                    placeholder="10"
                    className="w-16 p-1 border rounded text-black text-sm"
                    value={personality.delayMax || ''}
                    onChange={(e) => {
                      const value = parseInt(e.target.value) || 0;
                      setPersonality(prev => ({
                        ...prev,
                        delayMax: value
                      }));
                    }}
                    onBlur={() => {
                      // Validate and save on blur
                      const min = personality.delayMin || 0;
                      const max = personality.delayMax || 10;
                      if (min >= 0 && min <= 1000 && max >= 0 && max <= 1000 && min <= max) {
                        handleSavePersona();
                      }
                    }}
                  />
                  <span className="text-sm text-white">minutes</span>
                </div>
              </div>
              {(personality.delayMin !== undefined || personality.delayMax !== undefined) && (
                <div className="mt-1">
                  {(() => {
                    const min = personality.delayMin || 0;
                    const max = personality.delayMax || 10;
                    if (min < 0 || min > 1000 || max < 0 || max > 1000) {
                      return <span className="text-red-400 text-xs">Values must be between 0-1000</span>;
                    } else if (min > max) {
                      return <span className="text-red-400 text-xs">Minimum must be less than or equal to maximum</span>;
                    }
                    return null;
                  })()}
                </div>
              )}
            </div>
          </div>
          </>
          )}

          {view === 'craft' && (
          <>
          {/* New Product Links Card */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            <h2 className="text-2xl md:text-4xl mb-2 bg-gradient-to-r from-[#f3aacb] via-[#a3bffa] to-[#e6ebfc] bg-clip-text text-transparent drop-shadow-lg tracking-tight" style={{
              fontFamily: '"Inter", sans-serif',
              fontWeight: '800',
              letterSpacing: '-0.04em',
              lineHeight: '1.2em',
              color: '#ffffff'
            }}>
              {personality.name ? t('dashboard.productLinks.titleWithName', { name: personality.name }) : t('dashboard.productLinks.title')}
            </h2>
            <p className="text-sm mb-4 opacity-80">
              {t('dashboard.productLinks.subtitle')}
            </p>
            
            <div className="space-y-3">
              {productLinks.map((link, index) => (
                <div key={link.id} className="flex gap-2 items-center">
                  {/* Editable URL input */}
                  <input
                    type="url"
                    aria-label={t('dashboard.a11y.productLinkUrl', { index: index + 1 })}
                    className="flex-1 p-2 border rounded text-black text-sm"
                    value={link.url}
                    onChange={(e) => {
                      const newLinks = [...productLinks];
                      const existing = newLinks[index];
                      if (!existing) return;
                      newLinks[index] = { ...existing, url: e.target.value };
                      productLinksRef.current = newLinks;
                      setProductLinks(newLinks);
                    }}
                    onFocus={(e) => { e.currentTarget.dataset.initialValue = e.currentTarget.value; }}
                    onBlur={(e) => {
                      // Review #19: save once when the edit is finished, not per keystroke.
                      if (e.currentTarget.value !== e.currentTarget.dataset.initialValue) {
                        void handleSavePersona();
                      }
                    }}
                    placeholder={t('dashboard.productLinks.placeholder')}
                  />
                  
                  {/* Action Type Combobox */}
                  <select
                    aria-label={t('dashboard.a11y.productLinkActionType', { index: index + 1 })}
                    className="p-2 border rounded text-black text-sm min-w-[180px]"
                    value={link.actionType}
                    onChange={(e) => {
                      const newLinks = [...productLinks];
                      const existing = newLinks[index];
                      if (!existing) return;
                      newLinks[index] = { ...existing, actionType: e.target.value };
                      productLinksRef.current = newLinks;
                      setProductLinks(newLinks);
                      void handleSavePersona();
                    }}
                  >
                    <option value="buy">{t('dashboard.productLinks.actionTypes.userShouldBuy')}</option>
                    <option value="follow">{t('dashboard.productLinks.actionTypes.userShouldFollow')}</option>
                    <option value="subscribe">{t('dashboard.productLinks.actionTypes.userShouldSubscribe')}</option>
                  </select>
                  
                  {/* Sending Behavior Combobox */}
                  <select
                    aria-label={t('dashboard.a11y.productLinkSendingBehavior', { index: index + 1 })}
                    className="p-2 border rounded text-black text-sm min-w-[200px]"
                    value={link.sendingBehavior}
                    onChange={(e) => {
                      const newLinks = [...productLinks];
                      const existing = newLinks[index];
                      if (!existing) return;
                      newLinks[index] = { ...existing, sendingBehavior: e.target.value };
                      productLinksRef.current = newLinks;
                      setProductLinks(newLinks);
                      void handleSavePersona();
                    }}
                  >
                    <option value="proactive">{t('dashboard.productLinks.sendingBehavior.proactive')}</option>
                    <option value="situational">{t('dashboard.productLinks.sendingBehavior.situational')}</option>
                  </select>
                  
                  {/* Edit Button */}
                  <button
                    type="button"
                    aria-label={t('dashboard.a11y.editItem', { item: link.url || '' })}
                    className="text-blue-500 hover:text-blue-700 px-3 py-2 border border-blue-500 rounded hover:bg-blue-500 hover:text-white transition-colors"
                    onClick={() => handleOpenEditModal(link)}
                    title={tCommon('edit')}
                  >
                    ✏️
                  </button>
                  
                  {/* Delete Button */}
                  <button
                    type="button"
                    aria-label={t('dashboard.a11y.removeItem', { item: link.url || '' })}
                    className="text-red-500 hover:text-red-700 px-3 py-2 border border-red-500 rounded hover:bg-red-500 hover:text-white transition-colors"
                    onClick={() => {
                      const newLinks = productLinks.filter((_, i) => i !== index);
                      setProductLinks(newLinks);
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
              <button
                className="text-blue-500 hover:text-blue-700 border border-blue-500 px-4 py-2 rounded hover:bg-blue-500 hover:text-white transition-colors"
                onClick={handleOpenAddModal}
              >
                + {t('dashboard.productLinks.addButton')}
              </button>
            </div>
          </div>
          </>
          )}
        </div>
      </div>
      )}
      </main>
      </div>
      {/* Action Buttons */}
      {saveMessage && <span className="ml-4 text-sm text-green-400">{saveMessage}</span>}
      {/* Unsaved changes dialog */}
      <Dialog
        open={showUnsavedDialog}
        onOpenChange={(open) => {
          setShowUnsavedDialog(open);
          if (!open) setPendingPersonaId(null); // dismissing = cancel: selection and edits stay
        }}
      >
        <DialogContent className="bg-white text-black">
          <DialogHeader>
            <DialogTitle>{t('dashboard.unsavedChanges')}</DialogTitle>
            <DialogDescription>
              {t('dashboard.unsavedChangesDescription')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button
              className="px-4 py-2 bg-gray-200 rounded hover:bg-gray-300"
              onClick={() => {
                setShowUnsavedDialog(false);
                setPendingPersonaId(null);
              }}
            >
              {tCommon('cancel')}
            </button>
            <button
              className="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700"
              onClick={async () => {
                const target = pendingPersonaId;
                setShowUnsavedDialog(false);
                setPendingPersonaId(null);
                if (target) await applyPersonaSelection(target);
              }}
            >
              {t('dashboard.continue')}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>





      {/* Delete Confirmation Dialog */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="bg-white text-black">
          <DialogHeader>
            <DialogTitle>{t('dashboard.deleteConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {personaToDelete && t('dashboard.deleteConfirmMessage', { name: personaToDelete.name })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button
              className="px-4 py-2 bg-gray-200 rounded hover:bg-gray-300"
              onClick={() => {
                setDeleteDialogOpen(false);
                setPersonaToDelete(null);
              }}
            >
              {tCommon('cancel')}
            </button>
            <button
              className="px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700"
              onClick={confirmDeletePersona}
            >
              {t('dashboard.deleteConfirm')}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* AI Persona Builder Modal */}
      <AIPersonaBuilderModal
        isOpen={aiPersonaBuilderModalOpen}
        onClose={() => setAiPersonaBuilderModalOpen(false)}
        onGenerate={handleAIPersonaGenerate}
        loading={loadingAI}
      />

      {/* Product Link Modal */}
      <ProductLinkModal
        isOpen={productLinkModalOpen}
        onClose={handleCloseProductLinkModal}
        onSave={handleAddProductLink}
        onUpdate={handleEditProductLink}
        initialValue={editingProductLink || undefined}
        isEditing={!!editingProductLink}
        currentLocale={currentLocale}
      />

      {/* AddValueModal */}
      {addValueModalConfig && (
        <AddValueModal
          isOpen={addValueModalOpen}
          onClose={() => setAddValueModalOpen(false)}
          onSave={addValueModalConfig.onSave}
          title={addValueModalConfig.title}
          placeholder={addValueModalConfig.placeholder}
          locale={currentLocale}
        />
      )}

      {/* EditValueModal */}
      {editingValue && (
        <EditValueModal
          isOpen={editValueModalOpen}
          onClose={() => setEditValueModalOpen(false)}
          onSave={handleEditValue}
          title={editingValue.title}
          currentValue={editingValue.oldValue}
          placeholder={editingValue.placeholder}
          locale={currentLocale}
        />
      )}

      {/* Footer */}
      <Footer locale={currentLocale} />

    </div>
  );
}

export default function Dashboard() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <DashboardContent />
    </Suspense>
  );
}
