import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Send,
  ShieldCheck,
  Sparkles,
  TrendingUp,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { apiRequest, formatDate, formatMoney } from '../../lib/api';
import type { AssistantAnswerResponse, AssistantInsightResponse } from '../../lib/types';
import {
  ErrorBanner,
  KpiCard,
  PageHeader,
  inputClass,
  primaryBtnClass,
} from '../../components/ui';

export function AssistantPage() {
  const { business } = useAuth();
  const currency = business?.currency || 'INR';

  const [insights, setInsights] = useState<AssistantInsightResponse | null>(null);
  const [question, setQuestion] = useState('');
  const [history, setHistory] = useState<AssistantAnswerResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState('');

  const loadInsights = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiRequest<AssistantInsightResponse>('/api/assistant/insights');
      setInsights(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load business insights.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInsights();
  }, [loadInsights]);

  const askQuestion = async (qText: string) => {
    const trimmed = qText.trim();
    if (!trimmed) return;
    setAsking(true);
    setError('');
    try {
      const res = await apiRequest<AssistantAnswerResponse>('/api/assistant/ask', {
        method: 'POST',
        body: { question: trimmed },
      });
      setHistory((prev) => [res, ...prev]);
      setQuestion('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to answer question right now.');
    } finally {
      setAsking(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void askQuestion(question);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Business Intelligence Assistant"
        subtitle="Ask plain-language questions about your revenue, profit, expenses, stock, receivables, and repairs — answered strictly from your verified business records."
      />

      <ErrorBanner message={error} onDismiss={() => setError('')} />

      {loading ? (
        <div className="bg-white border border-[#E5E0D8] rounded-xl p-10 text-center text-xs text-[#5C6268]">
          Analyzing your workspace records...
        </div>
      ) : (
        insights && (
          <>
            {/* Grounding Mode Notice */}
            <div className="bg-white border border-[#E5E0D8] rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 text-[#373D39]">
                <ShieldCheck className="w-4 h-4 text-[#4A5D44] shrink-0" />
                <span>
                  <span className="font-semibold text-[#1F2421]">Tenant-Scoped Grounded Data</span>
                  {' · '}
                  {insights.aiMode === 'gemini_grounded'
                    ? 'Gemini-assisted synthesis strictly grounded in your live Folio figures.'
                    : 'Deterministic Business Intelligence Engine (₹0 cost) — zero invented figures.'}
                </span>
              </div>
              <span className="text-[11px] text-[#5C6268]">{insights.period}</span>
            </div>

            {/* Summary KPI Strip */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <KpiCard
                label="Last 30 Days Revenue"
                value={formatMoney(insights.summary.last30Revenue, currency)}
                delta={
                  insights.summary.revenueTrendPct !== null
                    ? `${insights.summary.revenueTrendPct >= 0 ? '+' : ''}${insights.summary.revenueTrendPct}% vs prior 30d`
                    : 'No prior 30d baseline'
                }
              />
              <KpiCard
                label="30-Day Sales Forecast"
                value={
                  insights.summary.forecast30DaySales !== null
                    ? formatMoney(insights.summary.forecast30DaySales, currency)
                    : 'Insufficient Data'
                }
                delta={insights.summary.forecastBasis}
              />
              <KpiCard
                label="Recorded Net Profit"
                value={formatMoney(insights.summary.netProfit, currency)}
                delta={`Expenses: ${formatMoney(insights.summary.totalExpenses, currency)}`}
              />
              <KpiCard
                label="Pending Receivables"
                value={formatMoney(insights.summary.outstandingReceivables, currency)}
                delta={`${insights.summary.overdueCount} overdue · ${insights.summary.lowStockCount} low stock`}
              />
            </div>

            {/* Main Q&A + Insights Grid */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Conversational Grounded Q&A */}
              <div className="lg:col-span-7 space-y-4">
                <div className="bg-white border border-[#E5E0D8] rounded-xl p-5 space-y-4">
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-[#4A5D44]" />
                    <h2 className="font-display text-base font-semibold text-[#1F2421]">
                      Ask About Your Business
                    </h2>
                  </div>

                  <form onSubmit={handleSubmit} className="flex gap-2">
                    <input
                      type="text"
                      value={question}
                      onChange={(e) => setQuestion(e.target.value)}
                      placeholder="e.g. What is my net profit, top products, or 30-day sales forecast?"
                      className={inputClass}
                    />
                    <button
                      type="submit"
                      disabled={asking || !question.trim()}
                      className={`${primaryBtnClass} shrink-0 inline-flex items-center gap-1.5`}
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{asking ? 'Analyzing...' : 'Ask'}</span>
                    </button>
                  </form>

                  <div className="flex flex-wrap gap-2">
                    {insights.suggestedQuestions.map((q) => (
                      <button
                        key={q}
                        type="button"
                        disabled={asking}
                        onClick={() => void askQuestion(q)}
                        className="rounded-md border border-[#E5E0D8] bg-[#FAF8F5] hover:border-[#4A5D44] px-2.5 py-1.5 text-xs text-[#373D39] text-left cursor-pointer transition-colors"
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Answer Feed */}
                {history.length === 0 ? (
                  <div className="bg-white border border-[#E5E0D8] rounded-xl p-8 text-center space-y-2">
                    <BarChart3 className="w-7 h-7 text-[#8E9397] mx-auto" />
                    <p className="text-sm font-medium text-[#1F2421]">
                      Select a suggested question or type your own above
                    </p>
                    <p className="text-xs text-[#5C6268] max-w-md mx-auto">
                      Every answer shows the exact time period, supporting numbers, and Folio database tables used.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {history.map((item, idx) => (
                      <article
                        key={`${item.question}-${idx}`}
                        className="bg-white border border-[#E5E0D8] rounded-xl p-5 space-y-3"
                      >
                        <p className="text-xs font-semibold text-[#4A5D44]">Q: {item.question}</p>
                        <p className="text-sm text-[#1F2421] leading-relaxed whitespace-pre-line">
                          {item.answer}
                        </p>

                        {item.supportingMetrics.length > 0 && (
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1">
                            {item.supportingMetrics.map((m) => (
                              <div
                                key={m.label}
                                className="rounded-lg bg-[#FAF8F5] border border-[#EFECE6] px-3 py-2"
                              >
                                <p className="text-[11px] text-[#5C6268]">{m.label}</p>
                                <p className="text-xs font-semibold text-[#1F2421] tabular-nums mt-0.5">
                                  {m.value}
                                </p>
                              </div>
                            ))}
                          </div>
                        )}

                        <div className="pt-2 border-t border-[#EFECE6] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#5C6268]">
                          <span>Period: {item.period}</span>
                          <span>Sources: {item.dataSources.join(', ')}</span>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </div>

              {/* Right Column: Actionable Recommendations, Top Products, Unusual Transactions */}
              <div className="lg:col-span-5 space-y-4">
                <div className="bg-white border border-[#E5E0D8] rounded-xl p-5 space-y-3">
                  <div className="flex items-center gap-2">
                    <TrendingUp className="w-4 h-4 text-[#4A5D44]" />
                    <h3 className="font-display text-sm font-semibold text-[#1F2421]">
                      Actionable Recommendations
                    </h3>
                  </div>
                  {insights.recommendations.length === 0 ? (
                    <p className="text-xs text-[#5C6268]">No urgent issues detected.</p>
                  ) : (
                    <div className="space-y-3">
                      {insights.recommendations.map((rec, i) => (
                        <div
                          key={i}
                          className="rounded-lg border border-[#EFECE6] bg-[#FAF8F5] p-3.5 space-y-1.5"
                        >
                          <p className="text-xs font-semibold text-[#1F2421]">{rec.title}</p>
                          <p className="text-xs text-[#5C6268] leading-relaxed">{rec.detail}</p>
                          <Link
                            to={rec.actionPath}
                            className="inline-flex items-center gap-1 text-xs font-medium text-[#4A5D44] hover:underline pt-0.5"
                          >
                            <span>Open Department</span>
                            <ArrowRight className="w-3 h-3" />
                          </Link>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="bg-white border border-[#E5E0D8] rounded-xl p-5 space-y-3">
                  <h3 className="font-display text-sm font-semibold text-[#1F2421]">
                    Top Selling Products &amp; Models
                  </h3>
                  {insights.topProducts.length === 0 ? (
                    <p className="text-xs text-[#5C6268]">
                      Record sales to rank your top-performing items.
                    </p>
                  ) : (
                    <ul className="divide-y divide-[#F0ECE4] text-xs">
                      {insights.topProducts.map((p) => (
                        <li key={p.name} className="py-2 flex items-center justify-between gap-3">
                          <span className="font-medium text-[#1F2421] truncate">{p.name}</span>
                          <span className="text-[#5C6268] tabular-nums shrink-0">
                            {p.units} sold · {formatMoney(p.revenue, currency)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {insights.unusualTransactions.length > 0 && (
                  <div className="bg-white border border-[#E5E0D8] rounded-xl p-5 space-y-3">
                    <div className="flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 text-[#C45A28]" />
                      <h3 className="font-display text-sm font-semibold text-[#1F2421]">
                        Unusual Transactions Flagged
                      </h3>
                    </div>
                    <ul className="divide-y divide-[#F0ECE4] text-xs">
                      {insights.unusualTransactions.map((u, idx) => (
                        <li key={idx} className="py-2 space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-[#1F2421]">{u.reference}</span>
                            <span className="font-mono font-semibold text-[#C45A28] tabular-nums">
                              {formatMoney(u.amount, currency)}
                            </span>
                          </div>
                          <p className="text-[11px] text-[#5C6268]">
                            {formatDate(u.date)} · {u.reason}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          </>
        )
      )}
    </div>
  );
}
