import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, FlaskConical, Phone, ShieldCheck, Smartphone, Tv, Wifi, Zap } from 'lucide-react';
import {
  CABLE_PROVIDERS,
  detectNetworkFromPhone,
  ELECTRICITY_DISCOS,
  extractPlanDataSize,
  formatNaira,
  generateReference,
  MOBILE_NETWORKS,
  normalizeNigerianPhoneClient,
  type CableProvider,
  type MobileNetwork,
} from '../data/vtuCatalog';
import {
  executeVtuPurchase,
  fetchCablePlans,
  fetchElectricityServices,
  fetchVtuAirtimeServices,
  fetchVtuDataPlans,
  fetchVtuStatus,
  runSandboxPurchaseTest,
  sandboxCableTest,
  sandboxElectricityTest,
  verifyMeter,
  verifySmartcard,
  type SandboxPurchaseTestResult,
  type VtuAirtimeServiceCoverageItem,
  type VtuStatusResponse,
} from '../services/vtuService';
import type { ServicePlan, TransactionRecord, UserProfile } from '../types/vtu';

export type VtuTab = 'data' | 'airtime' | 'electricity' | 'cable';

interface ServicesWorkspaceProps {
  user: UserProfile;
  servicePlans: ServicePlan[];
  activeTab: VtuTab;
  onTabChange: (tab: VtuTab) => void;
  onPurchaseSuccess: (tx: TransactionRecord) => void;
  onNeedFunding: () => void;
}

const AIRTIME_AMOUNTS = [100, 200, 500, 1000, 2000, 5000];
const ELECTRICITY_AMOUNTS = [1000, 2000, 5000, 10000, 15000, 20000];

export function ServicesWorkspace({
  user,
  servicePlans,
  activeTab,
  onTabChange,
  onPurchaseSuccess,
  onNeedFunding,
}: ServicesWorkspaceProps) {
  // Data & Airtime state
  const [network, setNetwork] = useState<MobileNetwork>('MTN');
  const [bypassPorted, setBypassPorted] = useState(false);
  const [phone, setPhone] = useState(user.phone || '');
  const [planTypeFilter, setPlanTypeFilter] = useState<string>('All');
  const [selectedPlanId, setSelectedPlanId] = useState<string>('');
  const [airtimeAmount, setAirtimeAmount] = useState<string>('500');

  // Electricity state
  const [disco, setDisco] = useState<string>(ELECTRICITY_DISCOS[0].id);
  const [meterType, setMeterType] = useState<'Prepaid' | 'Postpaid'>('Prepaid');
  const [meterNumber, setMeterNumber] = useState('');
  const [electricityAmount, setElectricityAmount] = useState('5000');
  const [verifiedMeterName, setVerifiedMeterName] = useState('');
  const [electricityServices, setElectricityServices] = useState<any[]>([]);
  const [yedcConfirmed, setYedcConfirmed] = useState(false);

  const dynamicDiscos = useMemo(() => {
    const list = [...ELECTRICITY_DISCOS];
    if (yedcConfirmed && !list.some((d) => d.id === 'YEDC')) {
      list.push({ id: 'YEDC', name: 'Yola Electric (YEDC)', region: 'Adamawa, Taraba, Borno & Yobe' });
    }
    return list;
  }, [yedcConfirmed]);

  // Cable TV state
  const [cableProvider, setCableProvider] = useState<CableProvider>('DStv');
  const [smartcardNumber, setSmartcardNumber] = useState('');
  const [verifiedCableName, setVerifiedCableName] = useState('');
  const [selectedCablePlanId, setSelectedCablePlanId] = useState('');

  // Submission & VTU Provider state
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [vtuStatus, setVtuStatus] = useState<VtuStatusResponse | null>(null);
  const [vtugatePlans, setVtugatePlans] = useState<ServicePlan[]>([]);
  const [networkCounts, setNetworkCounts] = useState<Record<MobileNetwork, number>>({
    MTN: 0,
    Airtel: 0,
    Glo: 0,
    '9mobile': 0,
  });
  const [serviceIdsDiscovered, setServiceIdsDiscovered] = useState<string[]>([]);
  const [plansLoading, setPlansLoading] = useState(true);
  const [plansError, setPlansError] = useState('');
  const [pendingDataRef, setPendingDataRef] = useState<string>(() => generateReference('VTU_DATA'));
  const [sandboxOutcome, setSandboxOutcome] = useState<'success' | 'failure'>('success');
  const [sandboxTestLoading, setSandboxTestLoading] = useState(false);
  const [sandboxTestError, setSandboxTestError] = useState('');
  const [sandboxTestResult, setSandboxTestResult] = useState<SandboxPurchaseTestResult | null>(null);

  const [airtimeCoverage, setAirtimeCoverage] = useState<Record<
    MobileNetwork,
    VtuAirtimeServiceCoverageItem
  > | null>(null);
  const [airtimeServicesDiscoveredCount, setAirtimeServicesDiscoveredCount] = useState(0);
  const [airtimeServicesWarning, setAirtimeServicesWarning] = useState('');
  const [airtimeSandboxOutcome, setAirtimeSandboxOutcome] = useState<'success' | 'failure'>('success');
  const [airtimeSandboxLoading, setAirtimeSandboxLoading] = useState(false);
  const [airtimeSandboxError, setAirtimeSandboxError] = useState('');
  const [airtimeSandboxResult, setAirtimeSandboxResult] = useState<SandboxPurchaseTestResult | null>(null);

  const [elecSandboxOutcome, setElecSandboxOutcome] = useState<'success' | 'failure'>('success');
  const [elecSandboxLoading, setElecSandboxLoading] = useState(false);
  const [elecSandboxError, setElecSandboxError] = useState('');
  const [elecSandboxResult, setElecSandboxResult] = useState<SandboxPurchaseTestResult | null>(null);

  const [vtugateCablePlans, setVtugateCablePlans] = useState<ServicePlan[]>([]);
  const [cablePlansLoading, setCablePlansLoading] = useState(false);
  const [cableSandboxOutcome, setCableSandboxOutcome] = useState<'success' | 'failure'>('success');
  const [cableSandboxLoading, setCableSandboxLoading] = useState(false);
  const [cableSandboxError, setCableSandboxError] = useState('');
  const [cableSandboxResult, setCableSandboxResult] = useState<SandboxPurchaseTestResult | null>(null);

  useEffect(() => {
    let active = true;
    const loadPlans = async () => {
      setCablePlansLoading(true);
      try {
        const res = await fetchCablePlans(cableProvider, false);
        if (active && res.ok && res.plans && res.plans.length > 0) {
          setVtugateCablePlans(res.plans);
          if (!res.plans.some((p) => p.id === selectedCablePlanId)) {
            setSelectedCablePlanId(res.plans[0].id);
          }
        }
      } catch {
        if (active) {
          setVtugateCablePlans([]);
        }
      } finally {
        if (active) {
          setCablePlansLoading(false);
        }
      }
    };
    void loadPlans();
    return () => {
      active = false;
    };
  }, [cableProvider]);

  const handleVerifySmartcard = async () => {
    setErrorMsg('');
    const digits = smartcardNumber.replace(/\D/g, '');
    if (digits.length < 5) {
      setVerifiedCableName('');
      setErrorMsg('Enter a valid Smartcard or IUC number to verify.');
      return;
    }
    setLoading(true);
    try {
      const res = await verifySmartcard({
        provider: cableProvider,
        smartcardNumber: digits,
        phone: normalizedPhone || '08031234567',
      });
      setVerifiedCableName(res.customerName || `${cableProvider} Verified Subscriber`);
      if (res.plans && res.plans.length > 0) {
        setVtugateCablePlans(res.plans);
        setSelectedCablePlanId(res.plans[0].id);
      }
    } catch (err) {
      setVerifiedCableName('');
      setErrorMsg(err instanceof Error ? err.message : 'Smartcard verification failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleRunCableSandbox = async (e: React.FormEvent) => {
    e.preventDefault();
    setCableSandboxError('');
    setCableSandboxResult(null);
    const digits = smartcardNumber.replace(/\D/g, '');
    if (digits.length < 5) {
      setCableSandboxError('Enter a valid Smartcard or IUC number for testing.');
      return;
    }
    if (!selectedCablePlan) {
      setCableSandboxError('Select a TV bouquet before running the sandbox test.');
      return;
    }

    setCableSandboxLoading(true);
    try {
      const result = await sandboxCableTest({
        provider: cableProvider,
        smartcardNumber: digits,
        planCode: selectedCablePlan.id,
        planName: selectedCablePlan.name,
        amount: selectedCablePlan.price,
        phone: normalizedPhone || '08031234567',
        outcome: cableSandboxOutcome,
        reference: generateReference('SBX_CABLE'),
      });
      setCableSandboxResult(result);
    } catch (err) {
      setCableSandboxError(err instanceof Error ? err.message : 'Sandbox cable test failed.');
    } finally {
      setCableSandboxLoading(false);
    }
  };

  const handleRunElectricitySandbox = async (e: React.FormEvent) => {
    e.preventDefault();
    setElecSandboxError('');
    setElecSandboxResult(null);
    const amount = Number(electricityAmount);
    const digits = meterNumber.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 13) {
      setElecSandboxError('Enter a valid 10 to 13-digit meter number for testing.');
      return;
    }
    if (!Number.isFinite(amount) || amount < 500 || amount > 500000) {
      setElecSandboxError('Electricity sandbox test amount must be between ₦500 and ₦500,000.');
      return;
    }

    setElecSandboxLoading(true);
    try {
      const result = await sandboxElectricityTest({
        disco,
        meterType,
        meterNumber: digits,
        amount,
        phone: user.phone || '08031234567',
        outcome: elecSandboxOutcome,
        reference: generateReference('SBX_ELEC'),
      });
      setElecSandboxResult(result);
    } catch (err) {
      setElecSandboxError(err instanceof Error ? err.message : 'Sandbox electricity test failed.');
    } finally {
      setElecSandboxLoading(false);
    }
  };

  const loadVtuStatusAndPlans = async (refresh = false) => {
    setPlansLoading(true);
    setPlansError('');
    setAirtimeServicesWarning('');
    try {
      const [status, elecRes] = await Promise.all([
        fetchVtuStatus(),
        fetchElectricityServices(refresh).catch(() => null),
      ]);
      setVtuStatus(status);
      if (elecRes && elecRes.ok) {
        setElectricityServices(elecRes.services || []);
        setYedcConfirmed(Boolean(elecRes.yedcConfirmed));
      }
      if (status.vtuConfigured) {
        const [dataResult, airtimeResult] = await Promise.allSettled([
          fetchVtuDataPlans(refresh),
          fetchVtuAirtimeServices(refresh),
        ]);

        if (dataResult.status === 'fulfilled') {
          const res = dataResult.value;
          const loadedPlans = res.plans || [];
          setVtugatePlans(loadedPlans);
          setServiceIdsDiscovered(res.serviceIdsDiscovered || []);
          if (res.networkCounts) {
            setNetworkCounts(res.networkCounts);
          } else {
            setNetworkCounts({
              MTN: loadedPlans.filter((p) => p.provider === 'MTN' && p.active).length,
              Airtel: loadedPlans.filter((p) => p.provider === 'Airtel' && p.active).length,
              Glo: loadedPlans.filter((p) => p.provider === 'Glo' && p.active).length,
              '9mobile': loadedPlans.filter((p) => p.provider === '9mobile' && p.active).length,
            });
          }
        } else {
          setVtugatePlans([]);
          setServiceIdsDiscovered([]);
          setNetworkCounts({ MTN: 0, Airtel: 0, Glo: 0, '9mobile': 0 });
          setPlansError(
            dataResult.reason instanceof Error
              ? dataResult.reason.message
              : 'Unable to load VTUGATE data plans.'
          );
        }

        if (airtimeResult.status === 'fulfilled') {
          setAirtimeCoverage(airtimeResult.value.networkCoverage || null);
          setAirtimeServicesDiscoveredCount(airtimeResult.value.servicesDiscoveredCount || 0);
          if (airtimeResult.value.discoveryWarning) {
            setAirtimeServicesWarning(airtimeResult.value.discoveryWarning);
          }
        } else {
          setAirtimeCoverage(null);
          setAirtimeServicesDiscoveredCount(0);
        }
      } else {
        setVtugatePlans([]);
        setServiceIdsDiscovered([]);
        setNetworkCounts({ MTN: 0, Airtel: 0, Glo: 0, '9mobile': 0 });
        setAirtimeCoverage(null);
        setAirtimeServicesDiscoveredCount(0);
      }
    } catch (err) {
      setVtugatePlans([]);
      setServiceIdsDiscovered([]);
      setNetworkCounts({ MTN: 0, Airtel: 0, Glo: 0, '9mobile': 0 });
      setAirtimeCoverage(null);
      setAirtimeServicesDiscoveredCount(0);
      setPlansError(err instanceof Error ? err.message : 'Unable to load VTUGATE data plans.');
    } finally {
      setPlansLoading(false);
    }
  };

  useEffect(() => {
    void loadVtuStatusAndPlans(false);
  }, []);

  const vtuDataReady = Boolean(vtuStatus?.vtuConfigured && vtugatePlans.length > 0 && !plansError);
  const vtuAirtimeReady = Boolean(vtuStatus?.vtuConfigured && (vtuStatus?.airtimeSandboxConfigured ?? true));
  const vtuLiveReady = Boolean(vtuStatus?.vtuConfigured && !vtuStatus?.vtuLiveKeyBlocked);

  const dataPlans = useMemo(() => {
    const sourcePlans = vtuStatus?.vtuConfigured ? vtugatePlans : servicePlans;
    return sourcePlans.filter(
      (p) => p.category === 'data' && p.active && p.provider.toLowerCase() === network.toLowerCase()
    );
  }, [vtuStatus?.vtuConfigured, vtugatePlans, servicePlans, network]);

  const availablePlanTypes = useMemo(() => {
    const types = Array.from(new Set(dataPlans.map((p) => p.planType)));
    return ['All', ...types];
  }, [dataPlans]);

  const filteredDataPlans = useMemo(() => {
    if (planTypeFilter === 'All') return dataPlans;
    return dataPlans.filter((p) => p.planType === planTypeFilter);
  }, [dataPlans, planTypeFilter]);

  useEffect(() => {
    if (filteredDataPlans.length === 0) {
      if (selectedPlanId !== '') {
        setSelectedPlanId('');
      }
      return;
    }
    const stillExists = filteredDataPlans.some((p) => p.id === selectedPlanId);
    if (!stillExists) {
      setSelectedPlanId(filteredDataPlans[0].id);
      setPendingDataRef(generateReference('VTU_DATA'));
      setSandboxTestResult(null);
      setSandboxTestError('');
    }
  }, [filteredDataPlans, selectedPlanId]);

  const selectedDataPlan = useMemo(() => {
    return filteredDataPlans.find((p) => p.id === selectedPlanId) || filteredDataPlans[0] || null;
  }, [filteredDataPlans, selectedPlanId]);

  const selectedPlanDataSize = useMemo(() => {
    return selectedDataPlan ? extractPlanDataSize(selectedDataPlan) : '';
  }, [selectedDataPlan]);

  const normalizedPhone = useMemo(() => normalizeNigerianPhoneClient(phone), [phone]);
  const isPhoneEntered = phone.trim().length > 0;
  const isPhoneValid = normalizedPhone !== null;

  const cablePlans = useMemo(() => {
    const sourcePlans = vtugateCablePlans.length > 0 ? vtugateCablePlans : servicePlans.filter(
      (p) => p.category === 'cable' && p.active && p.provider.toLowerCase() === cableProvider.toLowerCase()
    );
    return sourcePlans;
  }, [vtugateCablePlans, servicePlans, cableProvider]);

  const selectedCablePlan = useMemo(() => {
    return cablePlans.find((p) => p.id === selectedCablePlanId) || cablePlans[0] || null;
  }, [cablePlans, selectedCablePlanId]);

  const handlePhoneChange = (val: string) => {
    setPhone(val);
    setErrorMsg('');
    setSandboxTestError('');
    setAirtimeSandboxError('');
    if (!bypassPorted) {
      const detected = detectNetworkFromPhone(val);
      if (detected && detected !== network) {
        setNetwork(detected);
        setPlanTypeFilter('All');
        setSelectedPlanId('');
        setPendingDataRef(generateReference('VTU_DATA'));
      }
    }
  };

  const handleVerifyMeter = async () => {
    setErrorMsg('');
    const digits = meterNumber.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 13) {
      setVerifiedMeterName('');
      setErrorMsg('Enter a valid 10 to 13-digit meter number to verify.');
      return;
    }
    setLoading(true);
    try {
      const res = await verifyMeter({ disco, meterNumber: digits, meterType });
      setVerifiedMeterName(res.customerName || `${disco} Verified Customer`);
    } catch (err) {
      setVerifiedMeterName('');
      setErrorMsg(err instanceof Error ? err.message : 'Meter verification failed.');
    } finally {
      setLoading(false);
    }
  };



  const handleBuyData = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    if (!vtuDataReady) {
      setErrorMsg('VTUGATE sandbox data plans are not ready yet. No wallet funds were deducted.');
      return;
    }
    if (!selectedDataPlan) {
      setErrorMsg('Please select a data bundle.');
      return;
    }
    if (!normalizedPhone) {
      setErrorMsg(
        'Enter a valid 11-digit Nigerian phone number starting with 070, 080, 081, 090, or 091 (e.g. 08031234567).'
      );
      return;
    }
    if (vtuStatus?.livePurchasesBlocked) {
      setErrorMsg(
        'Live provider purchase requests are blocked while VTUGATE sandbox mode is active. Use the Safe Sandbox Purchase Test below — no wallet funds were deducted.'
      );
      return;
    }
    if (user.walletBalance < selectedDataPlan.price) {
      setErrorMsg('Insufficient wallet balance for this data plan.');
      return;
    }

    setLoading(true);
    try {
      const tx = await executeVtuPurchase({
        user,
        type: 'data',
        provider: network,
        planId: selectedDataPlan.id,
        planName: `${selectedDataPlan.name} (${selectedPlanDataSize} · ${selectedDataPlan.validity})`,
        recipient: normalizedPhone,
        amount: selectedDataPlan.price,
        reference: pendingDataRef,
      });
      setPendingDataRef(generateReference('VTU_DATA'));
      onPurchaseSuccess(tx);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Data purchase failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleRunSandboxPurchaseTest = async () => {
    setSandboxTestError('');
    setSandboxTestResult(null);
    if (!vtuDataReady) {
      setSandboxTestError('VTUGATE sandbox data plans must finish loading before running the test.');
      return;
    }
    if (!selectedDataPlan) {
      setSandboxTestError('Select a data plan before running the sandbox purchase test.');
      return;
    }
    if (!normalizedPhone) {
      setSandboxTestError(
        'Enter a valid 11-digit Nigerian phone number starting with 070, 080, 081, 090, or 091 (e.g. 08031234567).'
      );
      return;
    }

    setSandboxTestLoading(true);
    try {
      const result = await runSandboxPurchaseTest({
        network,
        planId: selectedDataPlan.id,
        phone: normalizedPhone,
        outcome: sandboxOutcome,
        reference: generateReference('SBX_DATA'),
      });
      setSandboxTestResult(result);
    } catch (err) {
      setSandboxTestError(err instanceof Error ? err.message : 'Sandbox purchase test failed.');
    } finally {
      setSandboxTestLoading(false);
    }
  };

  const handleBuyAirtime = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    if (!vtuAirtimeReady) {
      setErrorMsg('VTUGATE Airtime sandbox is not configured yet. No wallet funds were deducted.');
      return;
    }
    const faceValue = Number(airtimeAmount);
    if (!Number.isFinite(faceValue) || faceValue < 50 || faceValue > 50000) {
      setErrorMsg('Airtime amount must be between ₦50 and ₦50,000.');
      return;
    }
    if (!normalizedPhone) {
      setErrorMsg(
        'Enter a valid 11-digit Nigerian phone number starting with 070, 080, 081, 090, or 091 (e.g. 08031234567).'
      );
      return;
    }
    if (vtuStatus?.livePurchasesBlocked) {
      setErrorMsg(
        'Live provider purchase requests are blocked while VTUGATE sandbox mode is active. Use the Safe Sandbox Airtime Test below — no wallet funds were deducted.'
      );
      return;
    }
    const payable = Math.round(faceValue * 0.98 * 100) / 100;
    if (user.walletBalance < payable) {
      setErrorMsg('Insufficient wallet balance for this airtime purchase.');
      return;
    }

    setLoading(true);
    try {
      const tx = await executeVtuPurchase({
        user,
        type: 'airtime',
        provider: network,
        planName: `${network} VTU Airtime (${formatNaira(faceValue)})`,
        recipient: normalizedPhone,
        amount: faceValue,
        reference: generateReference('VTU_AIRTIME'),
      });
      onPurchaseSuccess(tx);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Airtime purchase failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleRunAirtimeSandboxTest = async () => {
    setAirtimeSandboxError('');
    setAirtimeSandboxResult(null);
    if (!vtuAirtimeReady) {
      setAirtimeSandboxError('VTUGATE Airtime sandbox must be configured before running the test.');
      return;
    }
    const faceValue = Number(airtimeAmount);
    if (!Number.isFinite(faceValue) || faceValue < 50 || faceValue > 50000) {
      setAirtimeSandboxError('Airtime amount must be between ₦50 and ₦50,000.');
      return;
    }
    if (!normalizedPhone) {
      setAirtimeSandboxError(
        'Enter a valid 11-digit Nigerian phone number starting with 070, 080, 081, 090, or 091 (e.g. 08031234567).'
      );
      return;
    }

    setAirtimeSandboxLoading(true);
    try {
      const result = await runSandboxPurchaseTest({
        serviceType: 'airtime',
        network,
        amount: faceValue,
        phone: normalizedPhone,
        outcome: airtimeSandboxOutcome,
        reference: generateReference('SBX_AIRTIME'),
      });
      setAirtimeSandboxResult(result);
    } catch (err) {
      setAirtimeSandboxError(err instanceof Error ? err.message : 'Sandbox airtime test failed.');
    } finally {
      setAirtimeSandboxLoading(false);
    }
  };

  const handleBuyElectricity = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    const amount = Number(electricityAmount);
    const digits = meterNumber.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 13) {
      setErrorMsg('Enter a valid 10 to 13-digit meter number.');
      return;
    }
    if (!Number.isFinite(amount) || amount < 500 || amount > 500000) {
      setErrorMsg('Electricity payment must be between ₦500 and ₦500,000.');
      return;
    }
    if (user.walletBalance < amount) {
      setErrorMsg('Insufficient wallet balance for this electricity payment.');
      return;
    }

    setLoading(true);
    try {
      const tx = await executeVtuPurchase({
        user,
        type: 'electricity',
        provider: disco,
        planName: `${disco} ${meterType} Power`,
        recipient: digits,
        amount,
      });
      onPurchaseSuccess(tx);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Electricity payment failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleBuyCable = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    const digits = smartcardNumber.replace(/\D/g, '');
    if (digits.length < 5) {
      setErrorMsg('Enter a valid Smartcard or IUC number.');
      return;
    }
    if (!selectedCablePlan) {
      setErrorMsg('Please select a TV bouquet.');
      return;
    }
    if (user.walletBalance < selectedCablePlan.price) {
      setErrorMsg('Insufficient wallet balance for this bouquet.');
      return;
    }

    setLoading(true);
    try {
      const tx = await executeVtuPurchase({
        user,
        type: 'cable',
        provider: cableProvider,
        planName: `${selectedCablePlan.name} (${selectedCablePlan.validity})`,
        recipient: digits,
        amount: selectedCablePlan.price,
      });
      onPurchaseSuccess(tx);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Cable subscription failed.');
    } finally {
      setLoading(false);
    }
  };

  const serviceTabs: { id: VtuTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
    { id: 'data', label: 'Buy Data', icon: Wifi },
    { id: 'airtime', label: 'Airtime', icon: Smartphone },
    { id: 'electricity', label: 'Electricity', icon: Zap },
    { id: 'cable', label: 'Cable TV', icon: Tv },
  ];

  const airtimeFace = Number(airtimeAmount) || 0;
  const airtimePayable = Math.round(airtimeFace * 0.98 * 100) / 100;

  return (
    <section className="bg-white border border-purple-100 rounded-2xl p-5 sm:p-7 shadow-sm">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
        <div>
          <h2 className="font-display text-lg sm:text-xl font-bold text-slate-900">
            Instant VTU Checkout
          </h2>
          <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
            Select a service below · Atomic Naira wallet debit &amp; instant receipt ledger
          </p>
        </div>

        {/* Service Switcher */}
        <div className="grid grid-cols-4 gap-1 p-1 bg-purple-50 rounded-xl">
          {serviceTabs.map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  onTabChange(t.id);
                  setErrorMsg('');
                }}
                className={`min-h-[42px] px-2.5 sm:px-3.5 py-2 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
                  active ? 'bg-white text-violet-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {activeTab === 'data' && vtuStatus?.vtuConfigured ? (
        <div
          role="status"
          className={`mb-6 rounded-xl border px-4 py-3 text-xs sm:text-sm flex flex-wrap items-center justify-between gap-3 ${
            plansError
              ? 'border-rose-200 bg-rose-50 text-rose-950'
              : 'border-violet-200 bg-violet-50/80 text-violet-950'
          }`}
        >
          <div className="flex items-start gap-2.5">
            {plansError ? (
              <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-violet-700 shrink-0 mt-0.5" />
            )}
            <div className="space-y-0.5">
              <p className={`font-semibold ${plansError ? 'text-rose-950' : 'text-violet-950'}`}>
                {plansError
                  ? 'VTUGATE Catalog Sync Error · Live Purchases Disabled'
                  : 'VTUGATE Sandbox Mode Active · Live Purchases Disabled'}
              </p>
              <p className={`text-xs leading-relaxed ${plansError ? 'text-rose-800' : 'text-violet-800'}`}>
                {plansError
                  ? plansError
                  : plansLoading
                    ? 'Loading real MTN, Airtel, Glo, and 9mobile data plans from VTUGATE sandbox...'
                    : `Loaded ${vtugatePlans.length} sandbox plans${serviceIdsDiscovered.length > 0 ? ` across ${serviceIdsDiscovered.length} VTUGATE service ID(s)` : ''}. Wallet funds are deducted only after verified provider confirmation.`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadVtuStatusAndPlans(true)}
            disabled={plansLoading}
            className={`min-h-[34px] px-3 py-1.5 rounded-lg border bg-white text-xs font-semibold disabled:opacity-60 cursor-pointer ${
              plansError
                ? 'border-rose-300 text-rose-900 hover:bg-rose-100'
                : 'border-violet-300 text-violet-900 hover:bg-violet-100'
            }`}
          >
            {plansLoading ? 'Syncing Plans...' : 'Refresh Plans'}
          </button>
        </div>
      ) : activeTab === 'airtime' && vtuStatus?.vtuConfigured ? (
        <div
          role="status"
          className="mb-6 rounded-xl border border-violet-200 bg-violet-50/80 px-4 py-3 text-xs sm:text-sm text-violet-950 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="w-4 h-4 text-violet-700 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="font-semibold text-violet-950">
                VTUGATE Airtime Sandbox Active · Live Purchases Disabled
              </p>
              <p className="text-xs leading-relaxed text-violet-800">
                MTN, Airtel, Glo, and 9mobile airtime routes connected to VTUGATE sandbox
                {airtimeServicesDiscoveredCount > 0
                  ? ` (${airtimeServicesDiscoveredCount} service ID(s) discovered)`
                  : ''}
                . Live purchases remain blocked and sandbox testing never deducts wallet funds.
                {airtimeServicesWarning ? ` (${airtimeServicesWarning})` : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadVtuStatusAndPlans(true)}
            disabled={plansLoading}
            className="min-h-[34px] px-3 py-1.5 rounded-lg border border-violet-300 bg-white text-violet-900 text-xs font-semibold hover:bg-violet-100 disabled:opacity-60 cursor-pointer"
          >
            {plansLoading ? 'Syncing...' : 'Refresh Services'}
          </button>
        </div>
      ) : (
        <div
          role="status"
          className="mb-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs sm:text-sm text-amber-900 flex items-start gap-3"
        >
          <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold text-amber-950">
              {activeTab === 'data' || activeTab === 'airtime'
                ? 'Safe Test Mode · VTUGATE Sandbox API Key Required'
                : 'Safe Test Mode · Demo Catalog Only (Buy Data & Airtime Connected to VTUGATE)'}
            </p>
            <p className="text-xs text-amber-800 leading-relaxed">
              {(activeTab === 'data' || activeTab === 'airtime') && vtuStatus?.missingRequirements?.length
                ? `Missing server configuration: ${vtuStatus.missingRequirements.join(' · ')}. Purchases and wallet deductions remain safely blocked.`
                : 'Purchases and wallet deductions remain disabled for this service until connected and verified on the server.'}
            </p>
          </div>
        </div>
      )}

      {/* Network Selector shared by Data & Airtime */}
      {(activeTab === 'data' || activeTab === 'airtime') && (
        <div className="mb-6 space-y-4">
          <div>
            <span className="block text-xs font-medium text-slate-700 mb-2">
              Select Mobile Network
            </span>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              {MOBILE_NETWORKS.map((net) => {
                const selected = network === net.id;
                const netCount = activeTab === 'data' && vtuStatus?.vtuConfigured ? networkCounts[net.id] : null;
                const airtimeSvc =
                  activeTab === 'airtime' && vtuStatus?.vtuConfigured ? airtimeCoverage?.[net.id] : null;
                return (
                  <button
                    key={net.id}
                    type="button"
                    onClick={() => {
                      setNetwork(net.id);
                      setPlanTypeFilter('All');
                      setSelectedPlanId('');
                      setSandboxTestResult(null);
                      setSandboxTestError('');
                      setAirtimeSandboxResult(null);
                      setAirtimeSandboxError('');
                    }}
                    className={`min-h-[52px] px-3.5 py-2.5 rounded-xl border text-left flex items-center gap-3 transition-all cursor-pointer ${
                      selected
                        ? 'border-violet-700 bg-violet-50/70 ring-1 ring-violet-700'
                        : 'border-slate-200 bg-white hover:border-purple-200'
                    }`}
                  >
                    <span
                      className={`w-9 h-9 rounded-lg ${net.bgClass} ${net.textClass} font-display font-bold text-xs flex items-center justify-center shrink-0`}
                    >
                      {net.shortCode}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 truncate">{net.id}</p>
                      <p className="text-[11px] text-slate-500 truncate">
                        {netCount !== null
                          ? `${netCount} sandbox plan${netCount === 1 ? '' : 's'}`
                          : activeTab === 'airtime' && vtuStatus?.vtuConfigured
                            ? airtimeSvc?.serviceId
                              ? `Sandbox · ID ${airtimeSvc.serviceId}`
                              : 'VTUGATE Sandbox'
                            : net.label}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <label htmlFor="vtu-phone" className="text-xs font-medium text-slate-700">
                Recipient Phone Number
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-500 cursor-pointer">
                <input
                  type="checkbox"
                  checked={bypassPorted}
                  onChange={(e) => setBypassPorted(e.target.checked)}
                  className="rounded border-slate-300 text-violet-700 focus:ring-violet-600"
                />
                Ported number bypass
              </label>
            </div>
            <div className="relative">
              <Phone className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                id="vtu-phone"
                type="tel"
                required
                maxLength={20}
                value={phone}
                onChange={(e) => handlePhoneChange(e.target.value)}
                placeholder="08031234567"
                aria-invalid={isPhoneEntered && !isPhoneValid}
                className={`w-full min-h-[46px] pl-10 pr-4 py-2.5 rounded-xl border font-mono text-sm tabular-nums text-slate-900 focus:outline-none focus:ring-2 ${
                  isPhoneEntered && !isPhoneValid
                    ? 'border-rose-300 focus:ring-rose-500 bg-rose-50/40'
                    : isPhoneValid
                      ? 'border-emerald-300 focus:ring-violet-600'
                      : 'border-slate-200 focus:ring-violet-600'
                }`}
              />
            </div>
            {isPhoneEntered && !isPhoneValid ? (
              <p className="mt-1.5 text-xs text-rose-700" role="alert">
                Enter a valid 11-digit Nigerian mobile number starting with 070, 080, 081, 090, or 091 (e.g. 08031234567).
              </p>
            ) : isPhoneValid ? (
              <p className="mt-1.5 text-xs text-emerald-700 inline-flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                Valid Nigerian number ({normalizedPhone}) · Network: {network}
              </p>
            ) : (
              <p className="mt-1.5 text-[11px] text-slate-500">
                Accepts 11-digit Nigerian numbers (070, 080, 081, 090, 091) or +234 format.
              </p>
            )}
          </div>
        </div>
      )}

      {/* DATA TAB */}
      {activeTab === 'data' && (
        <form onSubmit={handleBuyData} className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-700">
              {network} Data Bundles ({filteredDataPlans.length})
              {vtuDataReady ? ' · VTUGATE Sandbox' : ' · Demo Catalog'}
            </span>
            <div className="flex items-center gap-1 p-1 bg-purple-50 rounded-lg">
              {availablePlanTypes.map((type) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => {
                    setPlanTypeFilter(type);
                    setSelectedPlanId('');
                    setSandboxTestResult(null);
                  }}
                  className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                    planTypeFilter === type
                      ? 'bg-white text-violet-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {type}
                </button>
              ))}
            </div>
          </div>

          {filteredDataPlans.length === 0 ? (
            <div className="p-6 rounded-xl border border-dashed border-purple-200 text-center text-sm text-slate-500">
              {plansError
                ? plansError
                : `No active ${network} plans in this category. Try switching filter to All or clicking Refresh Plans.`}
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
              {filteredDataPlans.map((plan) => {
                const isSelected = selectedDataPlan?.id === plan.id;
                const planSize = extractPlanDataSize(plan);
                return (
                  <button
                    key={plan.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => {
                      setSelectedPlanId(plan.id);
                      setPendingDataRef(generateReference('VTU_DATA'));
                      setErrorMsg('');
                      setSandboxTestResult(null);
                      setSandboxTestError('');
                    }}
                    className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between min-h-[104px] ${
                      isSelected
                        ? 'border-violet-700 bg-violet-50/80 ring-1 ring-violet-700'
                        : 'border-slate-200 bg-white hover:border-purple-300'
                    }`}
                  >
                    <div>
                      <p className="text-[11px] font-medium text-slate-500">
                        {plan.planType} · {planSize} · {plan.validity}
                      </p>
                      <p className="font-display text-sm font-bold text-slate-900 mt-1">
                        {plan.name.replace(new RegExp(`^${network}\\s+`, 'i'), '')}
                      </p>
                    </div>
                    <p className="font-mono text-base font-bold text-violet-800 tabular-nums mt-2">
                      {formatNaira(plan.price)}
                    </p>
                  </button>
                );
              })}
            </div>
          )}

          {selectedDataPlan && (
            <div className="p-3.5 rounded-xl bg-purple-50/70 border border-purple-200/80 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="space-y-0.5">
                <p className="text-slate-500 font-medium">Currently Selected Plan</p>
                <p className="font-semibold text-slate-900">
                  {selectedDataPlan.name} · {selectedPlanDataSize} · {selectedDataPlan.validity}
                </p>
              </div>
              <span className="font-mono text-sm font-bold text-violet-900 tabular-nums">
                {formatNaira(selectedDataPlan.price)}
              </span>
            </div>
          )}

          {errorMsg && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center justify-between gap-3">
              <span>{errorMsg}</span>
              {errorMsg.toLowerCase().includes('insufficient') && (
                <button
                  type="button"
                  onClick={onNeedFunding}
                  className="text-xs font-semibold text-violet-800 underline whitespace-nowrap cursor-pointer"
                >
                  Fund Wallet
                </button>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={loading || !selectedDataPlan || !vtuDataReady}
            className="w-full min-h-[48px] px-4 py-3 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 transition-colors cursor-pointer leading-snug"
          >
            {!vtuDataReady
              ? 'VTUGATE Test Key Required · Wallet Protected'
              : loading
                ? 'Verifying & Delivering Data...'
                : selectedDataPlan
                  ? `Buy ${selectedDataPlan.name} · ${selectedPlanDataSize} · ${selectedDataPlan.validity} · ${formatNaira(selectedDataPlan.price)}`
                  : 'Select a Data Plan'}
          </button>

          {/* SAFE SANDBOX PURCHASE TEST */}
          <div className="rounded-xl border border-violet-200 bg-slate-50/90 p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <FlaskConical className="w-4 h-4 text-violet-700 shrink-0 mt-0.5" />
                <div>
                  <p className="text-xs sm:text-sm font-semibold text-slate-900">
                    Safe Sandbox Purchase Test (Zero Wallet Deduction)
                  </p>
                  <p className="text-[11px] text-slate-600 mt-0.5">
                    Validates recipient phone &amp; selected VTUGATE plan, blocks live provider requests, and returns a mock success or failure response without touching real wallet funds.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1 p-1 bg-white border border-slate-200 rounded-lg shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setSandboxOutcome('success');
                    setSandboxTestResult(null);
                    setSandboxTestError('');
                  }}
                  className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                    sandboxOutcome === 'success'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Mock Success
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSandboxOutcome('failure');
                    setSandboxTestResult(null);
                    setSandboxTestError('');
                  }}
                  className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                    sandboxOutcome === 'failure'
                      ? 'bg-rose-600 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Mock Failure
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-600">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
                Live purchases blocked · Wallet balance stays {formatNaira(user.walletBalance)}
              </span>
              <button
                type="button"
                onClick={() => void handleRunSandboxPurchaseTest()}
                disabled={sandboxTestLoading || !vtuDataReady || !selectedDataPlan}
                className="min-h-[38px] px-4 py-2 rounded-lg border border-violet-300 bg-white text-violet-900 text-xs font-semibold hover:bg-violet-50 disabled:opacity-50 transition-colors cursor-pointer"
              >
                {sandboxTestLoading ? 'Running Sandbox Test...' : 'Run Sandbox Purchase Test'}
              </button>
            </div>

            {sandboxTestError && (
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800">
                {sandboxTestError}
              </div>
            )}

            {sandboxTestResult && (
              <div
                role="status"
                className={`p-3.5 rounded-lg border text-xs space-y-2 ${
                  sandboxTestResult.ok
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                    : 'bg-rose-50 border-rose-200 text-rose-950'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">
                    {sandboxTestResult.ok ? 'Sandbox Mock Purchase: SUCCESS' : 'Sandbox Mock Purchase: FAILED'}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px]">
                      {sandboxTestResult.reference}
                    </span>
                    {sandboxTestResult.transaction && (
                      <button
                        type="button"
                        onClick={() => onPurchaseSuccess(sandboxTestResult.transaction!)}
                        className="text-[11px] font-semibold underline cursor-pointer"
                      >
                        View Receipt
                      </button>
                    )}
                  </div>
                </div>
                <p className="leading-relaxed">{sandboxTestResult.message}</p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 border-t border-black/10 font-mono text-[11px]">
                  {sandboxTestResult.plan && (
                    <span>
                      Plan: {sandboxTestResult.plan.name} ({sandboxTestResult.plan.dataSize} · {sandboxTestResult.plan.validity})
                    </span>
                  )}
                  <span>Recipient: {sandboxTestResult.phone}</span>
                  <span>
                    Wallet: {formatNaira(sandboxTestResult.walletBalanceBefore)} → {formatNaira(sandboxTestResult.walletBalanceAfter)} (₦0 deducted)
                  </span>
                </div>
              </div>
            )}
          </div>
        </form>
      )}

      {/* AIRTIME TAB */}
      {activeTab === 'airtime' && (
        <form onSubmit={handleBuyAirtime} className="space-y-5">
          <div>
            <label htmlFor="airtime-amt" className="block text-xs font-medium text-slate-700 mb-2">
              Airtime Amount (₦) · Instant 2% VTU Discount
            </label>
            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 mb-3">
              {AIRTIME_AMOUNTS.map((amt) => (
                <button
                  key={amt}
                  type="button"
                  onClick={() => {
                    setAirtimeAmount(String(amt));
                    setAirtimeSandboxResult(null);
                    setAirtimeSandboxError('');
                  }}
                  className={`min-h-[42px] px-2 py-2 rounded-xl border font-mono text-xs font-semibold tabular-nums transition-colors cursor-pointer ${
                    Number(airtimeAmount) === amt
                      ? 'border-violet-700 bg-violet-700 text-white'
                      : 'border-slate-200 bg-white text-slate-700 hover:border-purple-300'
                  }`}
                >
                  ₦{amt.toLocaleString()}
                </button>
              ))}
            </div>
            <input
              id="airtime-amt"
              type="number"
              min={50}
              max={50000}
              required
              value={airtimeAmount}
              onChange={(e) => {
                setAirtimeAmount(e.target.value);
                setAirtimeSandboxResult(null);
                setAirtimeSandboxError('');
              }}
              className="w-full min-h-[46px] px-4 py-2.5 rounded-xl border border-slate-200 font-mono text-base font-semibold tabular-nums text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
            <p className="mt-1.5 text-[11px] text-slate-500">
              Valid airtime range: ₦50 – ₦50,000 per recharge.
            </p>
          </div>

          <div className="p-4 rounded-xl bg-purple-50/70 border border-purple-100 flex items-center justify-between text-sm">
            <span className="text-slate-600">You pay (2% discount applied)</span>
            <span className="font-mono font-bold text-violet-900 tabular-nums">
              {formatNaira(airtimePayable)}
            </span>
          </div>

          {errorMsg && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center justify-between gap-3">
              <span>{errorMsg}</span>
              {errorMsg.toLowerCase().includes('insufficient') && (
                <button
                  type="button"
                  onClick={onNeedFunding}
                  className="text-xs font-semibold text-violet-800 underline whitespace-nowrap cursor-pointer"
                >
                  Fund Wallet
                </button>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={loading || airtimeFace < 50 || airtimeFace > 50000 || !vtuAirtimeReady}
            className="w-full min-h-[48px] px-6 py-3 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 transition-colors cursor-pointer"
          >
            {!vtuAirtimeReady
              ? 'VTUGATE Test Key Required · Wallet Protected'
              : loading
                ? 'Sending Airtime...'
                : `Buy ${formatNaira(airtimeFace)} ${network} Airtime · Pay ${formatNaira(airtimePayable)}`}
          </button>

          {/* SAFE SANDBOX AIRTIME TEST */}
          <div className="rounded-xl border border-violet-200 bg-slate-50/90 p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <FlaskConical className="w-4 h-4 text-violet-700 shrink-0 mt-0.5" />
                <div>
                  <p className="text-xs sm:text-sm font-semibold text-slate-900">
                    Safe Sandbox Airtime Test (Zero Wallet Deduction)
                  </p>
                  <p className="text-[11px] text-slate-600 mt-0.5">
                    Validates recipient phone &amp; airtime amount across MTN, Airtel, Glo, or 9mobile, blocks live provider requests, and returns a mock success or failure response without touching real wallet funds.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1 p-1 bg-white border border-slate-200 rounded-lg shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setAirtimeSandboxOutcome('success');
                    setAirtimeSandboxResult(null);
                    setAirtimeSandboxError('');
                  }}
                  className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                    airtimeSandboxOutcome === 'success'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Mock Success
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAirtimeSandboxOutcome('failure');
                    setAirtimeSandboxResult(null);
                    setAirtimeSandboxError('');
                  }}
                  className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                    airtimeSandboxOutcome === 'failure'
                      ? 'bg-rose-600 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Mock Failure
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-600">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
                Live purchases blocked · Wallet balance stays {formatNaira(user.walletBalance)}
              </span>
              <button
                type="button"
                onClick={() => void handleRunAirtimeSandboxTest()}
                disabled={airtimeSandboxLoading || !vtuAirtimeReady}
                className="min-h-[38px] px-4 py-2 rounded-lg border border-violet-300 bg-white text-violet-900 text-xs font-semibold hover:bg-violet-50 disabled:opacity-50 transition-colors cursor-pointer"
              >
                {airtimeSandboxLoading ? 'Running Airtime Test...' : 'Run Sandbox Airtime Test'}
              </button>
            </div>

            {airtimeSandboxError && (
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800">
                {airtimeSandboxError}
              </div>
            )}

            {airtimeSandboxResult && (
              <div
                role="status"
                className={`p-3.5 rounded-lg border text-xs space-y-2 ${
                  airtimeSandboxResult.ok
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                    : 'bg-rose-50 border-rose-200 text-rose-950'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">
                    {airtimeSandboxResult.ok
                      ? 'Sandbox Mock Airtime: SUCCESS'
                      : 'Sandbox Mock Airtime: FAILED'}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px]">
                      {airtimeSandboxResult.reference}
                    </span>
                    {airtimeSandboxResult.transaction && (
                      <button
                        type="button"
                        onClick={() => onPurchaseSuccess(airtimeSandboxResult.transaction!)}
                        className="text-[11px] font-semibold underline cursor-pointer"
                      >
                        View Receipt
                      </button>
                    )}
                  </div>
                </div>
                <p className="leading-relaxed">{airtimeSandboxResult.message}</p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 border-t border-black/10 font-mono text-[11px]">
                  <span>
                    Airtime: {airtimeSandboxResult.network}{' '}
                    {formatNaira(airtimeSandboxResult.airtime?.amount ?? airtimeFace)} (Pay{' '}
                    {formatNaira(airtimeSandboxResult.airtime?.payableAmount ?? airtimePayable)})
                  </span>
                  <span>Recipient: {airtimeSandboxResult.phone}</span>
                  <span>
                    Wallet: {formatNaira(airtimeSandboxResult.walletBalanceBefore)} →{' '}
                    {formatNaira(airtimeSandboxResult.walletBalanceAfter)} (₦0 deducted)
                  </span>
                </div>
              </div>
            )}
          </div>
        </form>
      )}

      {/* ELECTRICITY TAB */}
      {activeTab === 'electricity' && (
        <form onSubmit={handleBuyElectricity} className="space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="disco-select" className="block text-xs font-medium text-slate-700 mb-1.5">
                Distribution Company (Disco)
              </label>
              <select
                id="disco-select"
                value={disco}
                onChange={(e) => {
                  setDisco(e.target.value);
                  setVerifiedMeterName('');
                }}
                className="w-full min-h-[46px] px-3.5 py-2.5 rounded-xl border border-slate-200 bg-white text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600"
              >
                {dynamicDiscos.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <span className="block text-xs font-medium text-slate-700 mb-1.5">Meter Type</span>
              <div className="grid grid-cols-2 gap-1 p-1 bg-purple-50 rounded-xl">
                {(['Prepaid', 'Postpaid'] as const).map((mt) => (
                  <button
                    key={mt}
                    type="button"
                    onClick={() => {
                      setMeterType(mt);
                      setVerifiedMeterName('');
                    }}
                    className={`min-h-[38px] rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                      meterType === mt
                        ? 'bg-white text-violet-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {mt}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div>
            <label htmlFor="meter-num" className="block text-xs font-medium text-slate-700 mb-1.5">
              Meter Number
            </label>
            <div className="flex gap-2">
              <input
                id="meter-num"
                type="text"
                inputMode="numeric"
                maxLength={15}
                required
                value={meterNumber}
                onChange={(e) => {
                  setMeterNumber(e.target.value);
                  setVerifiedMeterName('');
                }}
                placeholder="e.g. 45019283741"
                className="flex-1 min-h-[46px] px-3.5 py-2.5 rounded-xl border border-slate-200 font-mono text-sm tabular-nums text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600"
              />
              <button
                type="button"
                onClick={handleVerifyMeter}
                className="min-h-[46px] px-4 py-2.5 rounded-xl border border-purple-200 text-violet-900 text-xs sm:text-sm font-semibold hover:bg-violet-50 whitespace-nowrap cursor-pointer"
              >
                Verify Meter
              </button>
            </div>
            {verifiedMeterName && (
              <p className="mt-2 text-xs text-emerald-700 inline-flex items-center gap-1.5 font-medium">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                Verified Customer: {verifiedMeterName}
              </p>
            )}
          </div>

          <div>
            <label htmlFor="elec-amt" className="block text-xs font-medium text-slate-700 mb-2">
              Amount (₦)
            </label>
            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 mb-3">
              {ELECTRICITY_AMOUNTS.map((amt) => (
                <button
                  key={amt}
                  type="button"
                  onClick={() => setElectricityAmount(String(amt))}
                  className={`min-h-[42px] px-2 py-2 rounded-xl border font-mono text-xs font-semibold tabular-nums transition-colors cursor-pointer ${
                    Number(electricityAmount) === amt
                      ? 'border-violet-700 bg-violet-700 text-white'
                      : 'border-slate-200 bg-white text-slate-700 hover:border-purple-300'
                  }`}
                >
                  ₦{amt.toLocaleString()}
                </button>
              ))}
            </div>
            <input
              id="elec-amt"
              type="number"
              min={500}
              max={500000}
              required
              value={electricityAmount}
              onChange={(e) => setElectricityAmount(e.target.value)}
              className="w-full min-h-[46px] px-4 py-2.5 rounded-xl border border-slate-200 font-mono text-base font-semibold tabular-nums text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>

          {errorMsg && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center justify-between gap-3">
              <span>{errorMsg}</span>
              {errorMsg.toLowerCase().includes('insufficient') && (
                <button
                  type="button"
                  onClick={onNeedFunding}
                  className="text-xs font-semibold text-violet-800 underline whitespace-nowrap cursor-pointer"
                >
                  Fund Wallet
                </button>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={loading || !vtuLiveReady}
            className="w-full min-h-[48px] px-6 py-3 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 transition-colors cursor-pointer"
          >
            {!vtuLiveReady
              ? 'VTU Provider Required · Wallet Protected'
              : loading
                ? 'Generating Token...'
                : `Pay ${formatNaira(Number(electricityAmount) || 0)} · ${disco} ${meterType}`}
          </button>

          {/* Safe Sandbox Electricity Test Card */}
          <div className="mt-6 p-4 rounded-2xl bg-gradient-to-br from-purple-50 via-indigo-50/40 to-slate-50 border border-purple-200/80 space-y-3.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-purple-700 text-white flex items-center justify-center shadow-sm">
                  <FlaskConical className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-slate-900 tracking-wide uppercase">
                    Safe Sandbox Electricity Test
                  </h4>
                  <p className="text-[11px] text-slate-600">
                    Test {disco} {meterType} token generation with ₦0 wallet deduction.
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-1 p-1 bg-white border border-slate-200 rounded-lg shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setElecSandboxOutcome('success');
                    setElecSandboxResult(null);
                    setElecSandboxError('');
                  }}
                  className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                    elecSandboxOutcome === 'success'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Mock Success
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setElecSandboxOutcome('failure');
                    setElecSandboxResult(null);
                    setElecSandboxError('');
                  }}
                  className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                    elecSandboxOutcome === 'failure'
                      ? 'bg-rose-600 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Mock Failure
                </button>
              </div>
            </div>

            {elecSandboxError && (
              <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
                {elecSandboxError}
              </div>
            )}

            {elecSandboxResult && (
              <div
                className={`p-3.5 rounded-xl border text-xs space-y-1.5 ${
                  elecSandboxResult.ok
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-rose-50 border-rose-200 text-rose-900'
                }`}
              >
                <div className="flex items-center justify-between font-bold">
                  <span>
                    {elecSandboxResult.ok ? 'Sandbox Electricity Test Passed' : 'Sandbox Electricity Test Failed'}
                  </span>
                  <span className="font-mono text-[11px] px-2 py-0.5 rounded-md bg-white/80 border">
                    ₦0 Deducted
                  </span>
                </div>
                {elecSandboxResult.token && (
                  <p className="font-mono text-xs font-semibold bg-white/90 p-2 rounded border border-emerald-200">
                    Token / Receipt: {elecSandboxResult.token}
                  </p>
                )}
                <p className="text-[11px] opacity-90">
                  {elecSandboxResult.message || (elecSandboxResult.ok ? 'Token generated successfully in sandbox mode.' : 'Transaction failed gracefully.')}
                </p>
              </div>
            )}

            <button
              type="button"
              disabled={elecSandboxLoading}
              onClick={handleRunElectricitySandbox}
              className="w-full min-h-[42px] px-4 py-2 rounded-xl bg-purple-900 hover:bg-purple-950 text-white text-xs font-semibold transition-colors disabled:opacity-60 cursor-pointer flex items-center justify-center gap-2"
            >
              {elecSandboxLoading ? (
                <span>Running Sandbox Test...</span>
              ) : (
                <>
                  <FlaskConical className="w-3.5 h-3.5" />
                  <span>Run {disco} {meterType} Sandbox Test (₦0 Fee)</span>
                </>
              )}
            </button>
          </div>
        </form>
      )}

      {/* CABLE TV TAB */}
      {activeTab === 'cable' && (
        <form onSubmit={handleBuyCable} className="space-y-5">
          <div>
            <span className="block text-xs font-medium text-slate-700 mb-2">
              Select Cable TV Provider
            </span>
            <div className="grid grid-cols-3 gap-2.5">
              {CABLE_PROVIDERS.map((cp) => {
                const selected = cableProvider === cp.id;
                return (
                  <button
                    key={cp.id}
                    type="button"
                    onClick={() => {
                      setCableProvider(cp.id);
                      setSelectedCablePlanId('');
                      setVerifiedCableName('');
                    }}
                    className={`min-h-[48px] px-3 py-2.5 rounded-xl border flex items-center justify-center gap-2 text-sm font-semibold transition-all cursor-pointer ${
                      selected
                        ? 'border-violet-700 bg-violet-50 text-violet-950 ring-1 ring-violet-700'
                        : 'border-slate-200 bg-white text-slate-700 hover:border-purple-200'
                    }`}
                  >
                    <span className={`w-2.5 h-2.5 rounded-sm ${cp.colorClass.split(' ')[0]}`} />
                    {cp.name}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label htmlFor="iuc-num" className="block text-xs font-medium text-slate-700 mb-1.5">
              Smartcard / IUC Number
            </label>
            <div className="flex gap-2">
              <input
                id="iuc-num"
                type="text"
                inputMode="numeric"
                maxLength={14}
                required
                value={smartcardNumber}
                onChange={(e) => {
                  setSmartcardNumber(e.target.value);
                  setVerifiedCableName('');
                }}
                placeholder="e.g. 7029481029"
                className="flex-1 min-h-[46px] px-3.5 py-2.5 rounded-xl border border-slate-200 font-mono text-sm tabular-nums text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600"
              />
              <button
                type="button"
                onClick={handleVerifySmartcard}
                className="min-h-[46px] px-4 py-2.5 rounded-xl border border-purple-200 text-violet-900 text-xs sm:text-sm font-semibold hover:bg-violet-50 whitespace-nowrap cursor-pointer"
              >
                Verify IUC
              </button>
            </div>
            {verifiedCableName && (
              <p className="mt-2 text-xs text-emerald-700 inline-flex items-center gap-1.5 font-medium">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                Decoder Owner: {verifiedCableName}
              </p>
            )}
          </div>

          <div>
            <span className="block text-xs font-medium text-slate-700 mb-2">
              Choose {cableProvider} Bouquet
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {cablePlans.map((plan) => {
                const isSelected = selectedCablePlan?.id === plan.id;
                return (
                  <button
                    key={plan.id}
                    type="button"
                    onClick={() => setSelectedCablePlanId(plan.id)}
                    className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer flex items-center justify-between gap-3 min-h-[68px] ${
                      isSelected
                        ? 'border-violet-700 bg-violet-50/80 ring-1 ring-violet-700'
                        : 'border-slate-200 bg-white hover:border-purple-300'
                    }`}
                  >
                    <div>
                      <p className="font-display text-sm font-bold text-slate-900">{plan.name}</p>
                      <p className="text-[11px] text-slate-500 mt-0.5">{plan.validity}</p>
                    </div>
                    <p className="font-mono text-sm font-bold text-violet-800 tabular-nums shrink-0">
                      {formatNaira(plan.price)}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {errorMsg && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center justify-between gap-3">
              <span>{errorMsg}</span>
              {errorMsg.toLowerCase().includes('insufficient') && (
                <button
                  type="button"
                  onClick={onNeedFunding}
                  className="text-xs font-semibold text-violet-800 underline whitespace-nowrap cursor-pointer"
                >
                  Fund Wallet
                </button>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={loading || !selectedCablePlan || !vtuLiveReady}
            className="w-full min-h-[48px] px-6 py-3 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 transition-colors cursor-pointer"
          >
            {!vtuLiveReady
              ? 'VTU Provider Required · Wallet Protected'
              : loading
                ? 'Activating Bouquet...'
                : selectedCablePlan
                  ? `Subscribe ${selectedCablePlan.name} · ${formatNaira(selectedCablePlan.price)}`
                  : 'Select a Bouquet'}
          </button>

          {/* Safe Sandbox Cable Test Card */}
          <div className="mt-6 p-4 rounded-2xl bg-gradient-to-br from-purple-50 via-indigo-50/40 to-slate-50 border border-purple-200/80 space-y-3.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-purple-700 text-white flex items-center justify-center shadow-sm">
                  <FlaskConical className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-slate-900 tracking-wide uppercase">
                    Safe Sandbox Cable Test
                  </h4>
                  <p className="text-[11px] text-slate-600">
                    Test {cableProvider} subscription activation with ₦0 wallet deduction.
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-1 p-1 bg-white border border-slate-200 rounded-lg shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setCableSandboxOutcome('success');
                    setCableSandboxResult(null);
                    setCableSandboxError('');
                  }}
                  className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                    cableSandboxOutcome === 'success'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Mock Success
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCableSandboxOutcome('failure');
                    setCableSandboxResult(null);
                    setCableSandboxError('');
                  }}
                  className={`min-h-[32px] px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                    cableSandboxOutcome === 'failure'
                      ? 'bg-rose-600 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Mock Failure
                </button>
              </div>
            </div>

            {cableSandboxError && (
              <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
                {cableSandboxError}
              </div>
            )}

            {cableSandboxResult && (
              <div
                className={`p-3.5 rounded-xl border text-xs space-y-1.5 ${
                  cableSandboxResult.ok
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-rose-50 border-rose-200 text-rose-900'
                }`}
              >
                <div className="flex items-center justify-between font-bold">
                  <span>
                    {cableSandboxResult.ok ? 'Sandbox Cable Test Passed' : 'Sandbox Cable Test Failed'}
                  </span>
                  <span className="font-mono text-[11px] px-2 py-0.5 rounded-md bg-white/80 border">
                    ₦0 Deducted
                  </span>
                </div>
                {cableSandboxResult.token && (
                  <p className="font-mono text-xs font-semibold bg-white/90 p-2 rounded border border-emerald-200">
                    Activation Ref: {cableSandboxResult.token}
                  </p>
                )}
                <p className="text-[11px] opacity-90">
                  {cableSandboxResult.message || (cableSandboxResult.ok ? 'Subscription activated successfully in sandbox mode.' : 'Transaction failed gracefully.')}
                </p>
              </div>
            )}

            <button
              type="button"
              disabled={cableSandboxLoading}
              onClick={handleRunCableSandbox}
              className="w-full min-h-[42px] px-4 py-2 rounded-xl bg-purple-900 hover:bg-purple-950 text-white text-xs font-semibold transition-colors disabled:opacity-60 cursor-pointer flex items-center justify-center gap-2"
            >
              {cableSandboxLoading ? (
                <span>Running Sandbox Test...</span>
              ) : (
                <>
                  <FlaskConical className="w-3.5 h-3.5" />
                  <span>Run {cableProvider} Sandbox Test (₦0 Fee)</span>
                </>
              )}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
