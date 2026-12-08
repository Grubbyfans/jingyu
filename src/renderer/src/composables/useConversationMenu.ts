import { useLibraryStore } from '../stores/library'
import { useUiStore } from '../stores/ui'
import { useConversationActions } from './useConversationActions'
import { COPY } from '@shared/copy'
import type { MenuItem } from '../stores/ui'
import type { Conversation, Project } from '@shared/types'

export function useConversationMenu() {
  const ui = useUiStore()
  const library = useLibraryStore()
  const actions = useConversationActions()

  function projectSubmenu(conv: Conversation): MenuItem[] {
    const items: MenuItem[] = [
      { section: COPY.sidebar.moveToProject },
      {
        label: COPY.sidebar.noProject,
        icon: 'folder',
        checked: !conv.projectId,
        action: () => {
          void actions.moveToProject(conv, null)
        }
      }
    ]
    for (const project of library.projects) {
      items.push({
        label: project.name,
        icon: 'project',
        checked: conv.projectId === project.id,
        action: () => {
          void actions.moveToProject(conv, project.id)
        }
      })
    }
    items.push({
      label: COPY.sidebar.newProject,
      icon: 'folderPlus',
      action: () => {
        void actions.createProjectAndMove(conv)
      }
    })
    if (conv.projectId) {
      items.push({ divider: true })
      items.push({
        label: COPY.sidebar.removeFromProject,
        icon: 'folder',
        action: () => {
          void actions.moveToProject(conv, null)
        }
      })
    }
    return items
  }

  function openConversationMenu(x: number, y: number, conv: Conversation): void {
    const items: MenuItem[] = [
      {
        label: conv.pinned ? COPY.sidebar.unpin : COPY.sidebar.pin,
        icon: conv.pinned ? 'pinOff' : 'pin',
        action: () => {
          void actions.togglePin(conv)
        }
      },
      {
        label: COPY.sidebar.moveToProject,
        icon: 'folderPlus',
        hint: library.projects.find((p) => p.id === conv.projectId)?.name ?? '',
        action: () => {
          ui.openMenu(x, y, projectSubmenu(conv))
        }
      },
      {
        label: COPY.sidebar.rename,
        icon: 'pencil',
        action: () => {
          void actions.renameConversation(conv.id, conv.title)
        }
      },
      {
        label: conv.archived ? COPY.sidebar.unarchive : COPY.sidebar.archive,
        icon: conv.archived ? 'unarchive' : 'archive',
        action: () => {
          void actions.toggleArchive(conv)
        }
      },
      { divider: true },
      {
        label: COPY.sidebar.clearHistory,
        icon: 'trash',
        action: () => {
          void actions.clearHistory(conv.id)
        }
      },
      {
        label: COPY.sidebar.reset,
        icon: 'rotate',
        action: () => {
          void actions.restartConversation(conv.id)
        }
      },
      { divider: true },
      {
        label: COPY.sidebar.delete,
        icon: 'trash',
        danger: true,
        action: () => {
          void actions.deleteConversation(conv.id)
        }
      }
    ]
    ui.openMenu(x, y, items)
  }

  function openProjectMenu(x: number, y: number, project: Project, index: number): void {
    const total = library.projects.length
    const items: MenuItem[] = [
      {
        label: COPY.sidebar.renameProject,
        icon: 'pencil',
        action: () => {
          void actions.renameProject(project)
        }
      },
      {
        label: COPY.sidebar.moveProjectUp,
        icon: 'chevronUp',
        disabled: index <= 0,
        action: () => {
          void library.moveProject(project.id, -1)
        }
      },
      {
        label: COPY.sidebar.moveProjectDown,
        icon: 'chevronDown',
        disabled: index >= total - 1,
        action: () => {
          void library.moveProject(project.id, 1)
        }
      },
      { divider: true },
      {
        label: COPY.sidebar.deleteProject,
        icon: 'trash',
        danger: true,
        action: () => {
          void actions.deleteProject(project)
        }
      }
    ]
    ui.openMenu(x, y, items)
  }

  return {
    openConversationMenu,
    openProjectMenu
  }
}
