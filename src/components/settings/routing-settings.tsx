'use client';

import { useState, useEffect } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { SettingsPanelHead } from './settings-panel-head';
import { Route } from 'lucide-react';

export function RoutingSettings() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [mode, setMode] = useState<string>('manual');
  const [skipOffline, setSkipOffline] = useState(true);
  const [reassignOnReopen, setReassignOnReopen] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [maxOpenPerAgent, setMaxOpenPerAgent] = useState(25);
  const [slaFirstMinutes, setSlaFirstMinutes] = useState(15);
  const [slaNextMinutes, setSlaNextMinutes] = useState(60);

  useEffect(() => {
    async function load() {
      try {
        const res = await fetch('/api/routing/config');
        if (res.ok) {
          const data = await res.json();
          setMode(data.mode || 'manual');
          setSkipOffline(data.skip_offline ?? true);
          setReassignOnReopen(data.reassign_on_reopen ?? false);
          setEnabled(data.enabled ?? true);
          if (typeof data.max_open_per_agent === 'number') {
            setMaxOpenPerAgent(data.max_open_per_agent);
          }
          if (typeof data.sla_first_response_minutes === 'number') {
            setSlaFirstMinutes(data.sla_first_response_minutes);
          }
          if (typeof data.sla_next_response_minutes === 'number') {
            setSlaNextMinutes(data.sla_next_response_minutes);
          }
        }
      } catch (err) {
        console.error('Failed to load routing config', err);
      } finally {
        setLoading(false);
      }
    }
    load();
  }, []);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch('/api/routing/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          skip_offline: skipOffline,
          reassign_on_reopen: reassignOnReopen,
          enabled,
          max_open_per_agent: maxOpenPerAgent,
          sla_first_response_minutes: slaFirstMinutes,
          sla_next_response_minutes: slaNextMinutes,
        }),
      });

      if (!res.ok) {
        throw new Error('Failed to update routing configuration');
      }

      toast.success('Routing configuration updated');
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'An error occurred while saving.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div className="text-sm text-muted-foreground p-4">Loading...</div>;
  }

  return (
    <section>
      <SettingsPanelHead
        title="Lead Routing"
        description="Configure how new incoming conversations are assigned to your team members."
      />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Route className="h-4 w-4 text-primary" />
            Routing Rules
          </CardTitle>
          <CardDescription>
            Automatically assign incoming leads based on the routing mode you select.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={onSubmit} className="space-y-6">
            <div className="space-y-4">
              <div className="flex items-center justify-between rounded-lg border border-border p-3">
                <div>
                  <label className="text-sm font-medium text-foreground">
                    Enable Lead Routing
                  </label>
                  <p className="text-xs text-muted-foreground mt-1">
                    When disabled, all new leads stay unassigned in the inbox.
                  </p>
                </div>
                <Switch
                  checked={enabled}
                  onCheckedChange={(c) => setEnabled(c)}
                />
              </div>

              {enabled && (
                <>
                  <div className="space-y-3 pt-2">
                    <label className="text-sm font-medium text-foreground block">
                      Routing Mode
                    </label>
                    <Select
                      value={mode}
                      onValueChange={(v) => setMode(v || 'round_robin')}
                    >
                      <SelectTrigger className="max-w-sm">
                        <SelectValue placeholder="Select mode" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="manual">Manual</SelectItem>
                        <SelectItem value="round_robin">Round Robin</SelectItem>
                        <SelectItem value="load_balance">Load Balancing</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      {mode === 'manual' && 'New leads stay unassigned until manually picked up by an agent.'}
                      {mode === 'round_robin' && 'Assigns leads to team members in order evenly.'}
                      {mode === 'load_balance' && 'Assigns leads to the team member with the fewest open conversations.'}
                    </p>
                  </div>

                  {(mode === 'round_robin' || mode === 'load_balance') && (
                    <>
                      <div className="flex items-center justify-between border-t pt-5 mt-5">
                        <div>
                          <label className="text-sm font-medium text-foreground">
                            Skip Offline Agents
                          </label>
                          <p className="text-xs text-muted-foreground mt-1">
                            Only assign to team members who are currently online and active.
                          </p>
                        </div>
                        <Switch
                          checked={skipOffline}
                          onCheckedChange={(c) => setSkipOffline(c)}
                        />
                      </div>

                      <div className="flex items-center justify-between border-t pt-5">
                        <div>
                          <label className="text-sm font-medium text-foreground">
                            Reassign on Reopen
                          </label>
                          <p className="text-xs text-muted-foreground mt-1">
                            Re-route previously closed or snoozed conversations if a customer replies again.
                          </p>
                        </div>
                        <Switch
                          checked={reassignOnReopen}
                          onCheckedChange={(c) => setReassignOnReopen(c)}
                        />
                      </div>

                      <div className="space-y-1.5 border-t pt-5">
                        <label className="text-sm font-medium text-foreground block">
                          Max Open Conversations per Agent
                        </label>
                        <Input
                          type="number"
                          min={1}
                          max={500}
                          value={maxOpenPerAgent}
                          onChange={(e) => setMaxOpenPerAgent(Math.max(1, Number(e.target.value) || 1))}
                          className="max-w-xs"
                        />
                        <p className="text-xs text-muted-foreground">
                          Agents at or above this open conversation cap are skipped by auto-assignment.
                        </p>
                      </div>
                    </>
                  )}

                  <div className="grid grid-cols-1 gap-4 border-t pt-5 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="text-sm font-medium text-foreground block">
                        First Response SLA (minutes)
                      </label>
                      <Input
                        type="number"
                        min={1}
                        max={10080}
                        value={slaFirstMinutes}
                        onChange={(e) => setSlaFirstMinutes(Math.max(1, Number(e.target.value) || 15))}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-sm font-medium text-foreground block">
                        Next Response SLA (minutes)
                      </label>
                      <Input
                        type="number"
                        min={1}
                        max={10080}
                        value={slaNextMinutes}
                        onChange={(e) => setSlaNextMinutes(Math.max(1, Number(e.target.value) || 60))}
                      />
                    </div>
                  </div>
                </>
              )}
            </div>

            <div className="pt-4 mt-2 border-t">
              <Button type="submit" disabled={saving}>
                {saving ? 'Saving...' : 'Save Changes'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </section>
  );
}
